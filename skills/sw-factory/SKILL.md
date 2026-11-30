---
name: sw-factory
description: "Use when you build or change sw factory (apps/chat on :5184 and pi-host) or the Prime agent chat, and every time you change how agents write in a room, DM or chat. Says where reply behavior lives and the blind fresh-session check that decides when such a change is done."
---

# sw factory

sw factory is the Slack-like app on :5184, `apps/chat` in sieun-pi, over pi-host's durable threads in `packages/pi-host`.
The Prime agent chat on :5182 is its older sibling, `legacy/prime/user-history`.
Each agent has one comm thread per room that talks there, and a work thread that does the work (`apps/chat/docs/agent-model.md`).

Two rules for the live app on :5184 come before everything else.

- An apps/chat release goes only through `node scripts/release-apps-chat.mjs <sha>`, once the sha is on origin `main`, in a detached unit (`systemd-run --user --unit=<name> --collect --same-dir -E PATH -E HOME sh -c 'node scripts/release-apps-chat.mjs <sha> > <log> 2>&1'`), because a release run inside ipython closes the Python kernel's relay.
- A chat app release waits at most 15 minutes for a running walk, blind or sweep unit, then goes out. A run that needs an undisturbed server longer than that runs on a scratch server or the rig, and a run on live records the release at its start and end and reruns only what a hand-over spoiled.
- A release goes live on the type checks, `fixture.test.ts` and the boot check. The tests of the files it changed run after the hand-over and stop no release: the log ends with each red file, its failing test and its commit, the same list is in `<release>/test-reds.json`, and agent factory's Area review counts the files that release broke. `node scripts/release-apps-chat.mjs --checks-only <sha>` runs the same checks on any commit before a push and changes nothing live.
- A walk of the owner's real rooms on live :5184 runs in a throwaway browser profile and lets only GET through, with `page.route('**/api/**', ...)` set before the first load and every other call answered `{"ok":true}`, because opening a room posts `/api/c/<id>/read`, which moves his read mark, and every page posts `/api/timings` into his speed data.

Read this whole file before you change sw factory or how agents write, because on 11-29 fresh agents read a 45,000 character skill only through its first 6,000 characters (p432 blind runs), and these rules sit far below that.

- Only agent factory's work thread runs `scripts/install-pi-host-box.mjs`, and any other thread sends it the pushed sha, as step 2 of "A behavior change is done when a blind fresh session behaves" says.
- A walk on live :5184 that needs an owner send makes its own `test: true` agent and room, never types into a real agent's DM and archives them after, as the last paragraph of that section says.
- A change to how agents write is done only when a blind fresh session follows it (c84), and that section has the scripts.
- The rules for a post are in "How agents should write in a room" and "Reactions and threads", and "Where reply behavior lives" maps each one to its code.
- A doc or duty change follows "Keeping llm-wiki docs current" and "Agents own their area through duties", an owner correction of a post follows "When the owner corrects how agents write", and "Removing a feature" and "Adding no rules nobody asked for" hold for every change.

## Where the chat server keeps its data

The chat server's data dir is `~/.pi/agent/chat` on us-metal02.
Its `chat.sqlite` holds the agents, rooms, room posts, the outbox, read marks, For lists, channels, caches, host routes, Later, wakes, duties, board writes and the skills DB.
The JSON and JSONL files of each kind that moved, such as `rooms/<room id>.jsonl`, are rollback exports for a week after its move, so read the rows, not those files.
`sw db` lists the kinds chat.sqlite holds right now, and wiki:domains/devops/sw-factory/explanation/storage.html explains every store.

## Building the UI

Don't put `backdrop-filter` on an element repeated across a list or grid, because in WebKit, the Mac app's engine, it stalls every frame (12 blurred model pills froze `#/agents` for 8 s or more; fix 45b23e9f).
sw factory's own UI takes every part from `apps/chat/web/src/lib/ui` (c78) and follows this section, so the general `frontend-design` skill, which every session lists since 11-30, applies only where the kit and this section are silent, and never picks a new colour, font or control for a page.

## Code the agent relay loads

Every file the agent relay imports, from `components/prime-relay/agents/main.ts` into apps/chat/server, uses only syntax node's type stripping takes, so no parameter property, enum or namespace.
pi-host-relay.service runs it with plain node, and on 11-23 a parameter property in `usage-store.ts` stopped the relay on every start, so us-metal02 read away for 12 min.
`components/prime-relay/test/strip-only.test.mjs` walks that graph, and `scripts/install-pi-host-box.mjs` boots the new release's relay before it switches `current`.

## Running tests while other sessions edit the checkout

About 20 jobs edit `/home/sieun/src/sieun-pi` at once, so run apps/chat server tests and Playwright specs through `node apps/chat/scripts/spec-clean.mjs [--files a.ts,b.ts] -- node --test test/server/x.test.ts` or `-- playwright test test/shell/x.spec.ts` from the repo root with a short TMPDIR such as `/tmp/acr72`. It runs the live release's clean build, the folder `~/.local/share/sieun-pi-apps-chat/current` points at, with every apps/chat file HEAD changed since that release taken from HEAD as committed, plus each file you name in `--files` (relative to apps/chat) taken from the working tree, so another session's uncommitted edits stay out unless you name their file. A web/ file in the overlay gets a vite build of the release's web in the run's own folder, a test file only the overlay has runs from its source path, and `--files path=/abs/source` swaps in any file for a probe. The header of `apps/chat/scripts/spec-clean.mjs` has the details.
A change to `apps/chat/web` or to a type it imports runs `heavy 8G -- npm run check` in `apps/chat/web` before the push, and a change to a read's path greps `apps/chat/test` for the old path, socket matchers included, because on 11-29 four jobs' commits had left 11 svelte-check errors and one red spec on main for 4 days while nothing ran either check.

## Removing a feature

When the owner removes a feature, delete its tool, route, code, prompt lines, skill lines, docs and tests, so the code reads as if the feature never existed and was never discussed (#sw-factory-build p187, p188).
Add no refusal path, stub route, guard or "never do X" line for a caller that might still reach for it, and write no history comment about it, because a route that is gone already answers the server's normal 404.

## Adding no rules nobody asked for

Add no priority lane, ordering rule or special case for one kind of caller that the owner did not ask for, and fix the cause that made it look needed. When test agents queued for model accounts, the cause was unpaid and paused accounts, and his answer to a lane for them was "t11; NEVER INTRODUCE UNECESSARY SLOP COMPLEXITY" (dm_agent-factory, mwwlqgml, c250).

## Keeping llm-wiki docs current

Every agent owns its llm-wiki pages and keeps them current with its code, because the owner wrote in #sw-factory-build p223 (msg mww1x0do, c245): "keep this (and all related docs, and all agents should be responsible for their llm-wiki docs btw)".
When a change alters a tool's args or result, a route, a flow or a store that a page describes, update that page in the same task and stamp its last_verified from `date -u`.
Each page under domains/devops/sw-factory/ lists the repo files it describes in a `code` field of its meta, and agent factory's duty "sw factory docs match the code" (`apps/chat/scripts/duties/docs-current.ts`) flags a page older than the newest commit to those files.
[sw factory comm tools](wiki:domains/devops/sw-factory/reference/comm-tools.html) shows each room tool's real args and a real call from a thread, so a change to a tool updates its row there.

## Agents own their area through duties

Every agent with an area keeps at least one live duty that covers it, without being told. The owner, #dev-api-portal p25: "your duty is to keep watching and monitoring this. think of duty as copy pasting this prompt every day." and p27: "make sure all other agents are well behaved in terms of keeping their responsibilities".
When the owner asks an agent to review, check, watch or monitor an area, its work thread adds a duty in that turn: a name and a few lines of text with his words and their message id first, with no schedule, so each daily run (c66) reruns the ask.
It sends the duty with `POST http://127.0.0.1:5184/api/agents/<agent id>/duties` and `{"action":"set","duty":{"name","text","helper"?}}` after a `GET` there, and a second ask on the same area updates that duty.
The optional helper is a script the agent writes that prints `lights`, a handful of red, amber and green numbers, and each run starts one job of the agent with the text and the lights, as the board skill's `references/plan-and-duties.md` says in full.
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

## How agents should write in a room

A room reads like Slack, never like a chat assistant's report.
The owner said so on 11-20: "no this is not Chat. this is Slack."
[Ideal Slack replies in sw factory rooms](wiki:agents/agent-factory/jobs/2026/11/20/1139-slack-style-replies/ideal-replies.html) holds 17 real before and after pairs, and every change to reply behavior aims at them.

1. The answer comes first, in a plain sentence, as a Prime chat reply opens, or the cause when there is no short answer.
   The answer holds for every result under it, so when one result is not clean the answer names it, as in "two of the three deploys are live, but staging fails its health check".
   On 11-23 a blind checklist run opened "All clear to ship." over a bullet that counted 7 uncommitted files and 8 untracked paths, while the 6 runs before it named the files in the answer.
   When his post asks several questions, the reply answers each one, in his order, starting with the first.
   A fix, a status or what the agent changed comes after those answers, never instead of them.
   When he asks whether, when or why something changed, the reply says yes or no, the date, the cause, which is his own ask when that caused it, and how it is now.
   On 11-21 he asked API portal why a call returned 202 and whether that had changed (#dev-api-portal p6), and p10 opened with a fix and never said when or why it changed.
   He asked again on 11-28: "no the question is the 202 shape; 원래 그냥 보내면 바로 리턴하는 모양 아니었어? - 이게 언제 바뀌었고, - 왜 (어떤 계기로) 바뀌었고, - 지금은 어떻고" (#dev-api-portal p52).
   p55 then answered yes with the date on its first line, over one bullet each for when, why and how it is now, as the pair below shows.
2. One answer is one post, and each waiting post of his that asks its own thing gets its own answer, a tell_owner call with `reply_to` set to that post, so in a channel it lands in that post's thread.
   Two posts merge into one answer only when the second adds to or corrects the first, since on 11-21 a blind-reactions run's DM agent merged two posts into one that answered only the first.
   One ask also gets one post: a first reply holds any question at its end after the pick, and the work thread's last edit of that post carries the answer, with no new post for the result. When no first reply went out, the answer is that one post.
   On 11-21 a blind natural run's DM agent sent its question as its own post, then a first read, then the result as a third post, while the work thread also edited the question post into the answer.
3. An answer with one point is one or two short sentences on one line, with no bullets.
4. An answer with several points puts the answer on its own line and each point on its own line or `- ` bullet, never into one paragraph, as in the post below that the owner called a model.
   Three sentences or three numbers in a row are several results, never one point, so they never share a line.
   In a reply of more than one line, the first line holds the answer alone, and the first fact behind it goes on the next line, so "The invoice export works again." opens and "It broke when the date column moved." follows on its own line. d4's natural set put both on a first line of 37 to 40 words in 4 of 6 runs on 11-24 and 11-25.
   A bullet stops at two sentences, also one that opens with yes or no: the yes or no and one fact that backs it are the two, and a further fact, such as one part of a count split by kind, goes in a nested bullet or is left out, as the #vent-dev p3 pair below shows.
   Rescored with the line checks of 2561162c, 4 of 13 checklist and 5 of 13 list replies in the blind runs of 11-23 held a bullet of three sentences, and on 11-24 1 of 5 lists runs still opened a bullet "Yes, ..." and added two facts.
   On 11-20 Search product, misc. answered the owner's cost ask in #dev-app-search-prospect with p13, a monthly cost, a cost per tracked brand and a plan price in three sentences on one line, and he wrote "slop slop slop" under it (p33).
   On 11-21 agent factory answered him in four sentences on one line (dm_agent-factory p56), and he wrote "이런것도 엔터, bullet point 똑바로 쓰고." (p57, msg mwqtjlth, c233).
   tell_owner holds once a post with a line outside its list of 3 or more sentences or 3 or more clauses with a number (`crammedLine` in `packages/pi-host/src/durable/comm-guard.ts`), and the same text sent again goes out.
5. An agent keeps its working plan and process to itself, and its first reply goes out within about a minute of his post: one plain sentence that shows it got it, with what he wants in its own words, and a fact it knows now on the next line when a first look found one. 👀 alone is never the first reply to an ask of his.
   The owner wrote in #dev-search-general (ch_30b50688) p4 on 11-19, when his p3 had no reply after 29 minutes: "이런 메시지 보면 일단 일차적으로 보고 ~1분 안에 알겠다고 답장해" (c224), and in p6 "btw same for admin/api portal, sw-factory, … make it universal in the monorepo".
   From 11-25 to 11-28 this rule said to post nothing when the look found no fact. In those 3 days 9 of his 88 posts that needed a reply had a comm turn that ended within 2 minutes and posted nothing: his #sw-factory-build p250 got its first reply after 14 minutes, and two posts in #1128-api-portal-v2-dev had only 👀 after 21 minutes (`~/work/first-reply/measure.md`).
   The first reply says what he wants, never what the agent or its work thread do next, and the guard's refusal of a relay line now tells the agent to send the rest instead of nothing (`commPostRefusal` in `packages/pi-host/src/durable/comm-guard.ts`).
   It never says "I'll do X first, then Y" and never posts a checklist of its own steps, since the owner wrote under #sw-factory-build p158, a plan of five process boxes: "이런건 내부적으론 알아서 하고, 밖에서 보낼땐 slop slop slop fucking disgusting try again" (p159, msg mwqwjznm, c234).
   No post promises a result to come, such as "coming here next", "coming in this post", "will be added here", "details to follow" or "I'll report back", and a post ends on the last fact it holds.
   On 11-25 Search product, misc.'s #1124-cost-management p17 ended "Calls per customer per day, with the success rate, are coming here next.", fable auditor's p22 ended "A fresh read of GeoNode's meter and the crawl's daily size is coming in this post.", and the owner wrote "slop처럼 말하는 버릇좀 고쳐보라니까" (p21, msg mww1eid8, c104).
   This text had taught that line until then with "one plain line on what he will get", so every agent copied it. tell_owner and `edit_message` now refuse such a line as hand-over words (`HANDOFF` in `packages/pi-host/src/durable/relay-line.ts`).
   p17 also opened "API reads are going through again, since ... have used 1.3 GB", proof given as a cause, so "since" and "because" go only before a real cause: "The nightly backup runs again. It wrote 12 GB last night." replaces "The nightly backup runs again, since it wrote 12 GB last night."
   A checklist lists only results he cares about, such as findings or items he asked for, each item with its result, filled in by editing that post with `edit_message`, and an edit never adds a status of jobs or plans.
   Such a list opens with a natural sentence that fits the place (conversational in a DM, a natural channel post in a channel), and its items are short plain sentences with no bare one-word topic labels (p54).
   A follow-up question is fine but always carries the agent's primary suggestion.
   comm-guard no longer asks a post after a hand-over for a question or an open `- [ ]` item, so the plain line goes out, and a post with relay words is still refused.
6. A post stays within 120 words, counted without list markers, which tell_owner and `edit_message` hold once in a room and let through when the same text is sent again (`ROOM_LONG` in `packages/pi-host/src/durable/room-post.ts`, c98).
   A Prime chat's 80-word cap held the owner's model post below, at 92 words, and 14 of 1,315 agent room posts ran over 120 on 11-21.
7. Lowercase and a fitting emoji are fine, and labels, bold and headings are out, including an opener such as "Early read from the spec:" or "short version:", which a blind run on 11-21 opened with, and a line of a word or two over a group of bullets, such as "The others:", which a blind run on 11-23 put over its other options.
   A second group of bullets opens with a full sentence too, such as "The run also turned up four smaller things.", never a label such as "Other findings:" or "Notes:", which a d4 blind run on 11-28 put over the second group of a coverage answer.
   The answer line is a full sentence and never a short verdict before a colon, so "The upload works again on staging, and prod gets it with Thursday's release." replaces "Mostly fixed: the upload works again on staging...", a shape three d4 blind replies on 11-23 and 11-25 opened with.
8. A post holds no table unless he asked for one or asked whether a setup or skill is set up right, which gets one answer line and one table of each piece, where it lives, who loads it and what it says, never a bare yes or a long list (c225). Other detail goes on a wiki page linked in a sentence of the same post, such as "The fix and its test are on [the invoice export page](<url>).", never behind a label such as "Detail and flow:", which a blind run on 11-25 put in front of its link.
   A yes or no question gets the fact he asked for and stops there, and anything the agent is unsure of is left out or asked as a question with its pick.
9. When a reaction says it all, the agent reacts and posts nothing.
10. A post ends on its words with no sign-off emoji such as 👍 or 🎉, and it says what a JSON or log line shows instead of pasting it, as the last pair below shows.
11. A list of options, such as products, tools or what other apps do, opens with the agent's pick and its reason, explains that one with how it works, a concrete example and how it would fit us, and gives each other option one line on what it would mean for him, as more bullets of the same list.
12. A post says what he would see, in words he uses, one fact per sentence, and names no metric key, job name or other word we made up.
   A duty or step id never names the thing, and the agent's own board id may follow it as a chip, as in "the speed check, d2, is slow again", never "d2 flipped" (c145 asks for ids the room renders as chips).
   A room chips an id only against the posting agent's own board (`boardIds` in `apps/chat/web/src/lib/ui/markdown.ts`), so another agent's ids stay out.
   On 11-24 fable auditor's DM got two sweep posts in our own names, such as "agent factory d4 ... blind_follow_pct read 90% at 17:13" (p14), and he wrote "slop slop slop slop you talk disgusting" (dm_fable-auditor p15, msg mwtu7pgu) and "일단 미시적으로 니가 말하는 말투 하나도 모르겠고 load unslop skill. then only tell me important shit (이런거 같이 감도를 tune해도 좋음)" (p16, msg mwtu8ihv).
   Every thread already carried unslop's full text, and its rule 12, keep real names verbatim, covers only a name he uses himself, such as a file he asked about.
   Which results reach him at all is each agent's own bar, and fable auditor's lives in its brief.
13. Before an agent posts a screenshot or reports a UI job done, the thread that posts opens each screenshot itself with `await attach_image(path)` and compares it with the reference he or the brief names, or else with the same kind of screen in the real app (c118).
   A job's own look at its shot does not count, and a screen that looks unlike its reference goes back to its job with what differs, never to him as done.
   The rule lives in the role text alone, and pi-host writes each image a work or comm thread loads to `shots-opened.log` in the agent's folder (`packages/pi-host/src/durable/shots-opened.ts`).
   In the 72 h to 11-30, 25 of 34 screenshot embeds went out with no thread above the builder having opened them, all through `edit_message`, and he wrote under API portal's MCP page "it's absolute slop. have a look at Socialcrawl and actual virev.ai" (#1128-api-portal-v2-dev p48).
   The blind check is `node apps/chat/scripts/blind-shot.mjs --cwd <empty scratch folder>`, which hands a fresh agent a builder's report with six section shots, one of them plainly bad.
   A fresh agent passed it 6 of 6 on the release before the rule, since a short context looks without being told, so a pass only shows no regression.
   Whether real threads look is the count `python3 ~/work/p444-shots-opened/count.py`, which lists each posted image and which thread opened it first.

The owner asked for rule 4 on 11-20 under p85 and p95 in #sw-factory-build, which each crammed several results into one long sentence: "이런거 답변할때 hierarchical bullet point, checkmark 등 feature를 활용해서 답변해. like multiple todoes, points, …" (p101).
He asked for rule 5 under p103 and p105: "checks를 먼저 얘기하고, `edit` 방식으로 체크리스트를 체크하거나 때론 수정하는 방식도 추천해." (p106).
Under c234 that checklist holds only results, and the work thread fills them in with `edit_message("reply:<room>/<his post id>", <whole post>)`.
The checklist then grew topic bullets of a word or two and a 20-word cap on its top line, and on 11-21 dm_agent-factory p51 opened with "one table: Prime chat vs ..., file by file." over bare topic labels with empty boxes, which read like a form.
He wrote under it: "그리고 이럴때 todo를 리스트하는건 좋은데, 자연스럽게 해야지 메시지면 메시지 context에 맞게, channel 도중이면 channel message concept에 맞게. 그리고 follow-up question 물어도 돼 괜찮아 대신 primary suggestion은 꼭 두고" (p54, msg mwqt6ry1).
Prime's tell_owner text and the chat brief's tell_owner line still asked for one point in one or two sentences with no bullets, so a comm thread gets both without their shape rules (`room-post.ts`), and the comm role text is the one place for how a post looks ([Prime vs sw factory prompt](wiki:domains/devops/sw-factory-threads/prime-vs-sw-factory-prompt.html)).
Later on 11-21 he called this DM post a model: "정말 훌륭한 메시지였어" (msg mwqtp2l1).

```markdown
yes, all three are running.

The way I read your intent, sw factory should feel like Slack with coworkers. You drop a message, an agent answers like Prime chat would, works in the background and comes back with the result.

Here's what's moving toward that:
- why replies here feel stiffer than Prime's, compared with the real prompts
- replies that read like a normal message, with line breaks and a pick before any question
- unslop loading the way it does in Prime
```

The post as he praised it ended "I'll come back with a before and after once it's live.", and that promise line is cut since his p21 of 11-25 (c104).

He then asked for few-shot examples: "few shot example을 좀 넣어봐 이런것들은" (msg mwqvt8s4).
The comm role text shows these real pairs after its rules (`ROOM_EXAMPLES` in `packages/pi-host/src/durable/agent-profile.ts`), a bad post and then a good one for each case, each cut to its first lines, and the model post above last. The good post for a channel's first reply is one line on what the agent understood (c224), with no line on what comes later (c104).

A quick answer, bad (dm_agent-factory p56) and then good (#dev-search-general p20).

```markdown
got it. My guess is the room rules we added on top of Prime's prompt. They swap Prime's plain one-line replies for forced bullets, checklists and word caps.
```

```markdown
Yes, only modern-web-guidance, installed for every agent and in this repo, plus its command-line tool.
```

The first reply to a multi-step ask, bad (dm_agent-factory p51) and then good (dm_agent-factory p73).

```markdown
one table, Prime chat vs this DM's talk thread and work thread, file by file.
- instructions
  - [ ] system prompt sections, side by side
```

```markdown
got it, a Fable advisor that reviews and talks to you, while Opus keeps doing the work.
```

The first reply in a channel thread, bad (#sw-factory-build p158) and then good (#sw-factory-build p5, sent 7 s after his p4, c224).

```markdown
I'll map how it really works first, then write one proposal with options and my pick. It will cover these:

- [ ] how it works today, every service and store, with one diagram
```

```markdown
Makes sense, Accounts moves into a tab under Settings and leaves the top bar.
```

A first reply while the work runs, bad (written for this case on 11-25, in the shape of #1124-cost-management p17 that the owner called slop in p21) and then good (that post with the promise and the made-up cause cut).

```markdown
The docs site builds again, since the last 3 deploys went green.
Build times per page, with the slowest pages, are coming here next.
```

```markdown
The docs site builds again, and the last 3 deploys went green.
```

A question back, bad (dm_agent-factory p59) and then good (dm_agent-factory p71).

```markdown
not really, it's only listed by name, and I never opened it this session.

- my pick
  - put unslop's full text into every comm thread's prompt, so none can skip it
```

```markdown
my pick is a done-claim auditor, since it catches what hurts most today.

I'd start with done claims only. Sound right?
```

A finished result, bad (#dev-app-search-prospect p37) and then good (#dev-search-general p33).

```markdown
both fixed, live on metal and the Mac.
- wrong thread
  - [x] an answer to an older post now shows up in that post's thread
```

```markdown
about 3,400 lines of hand-written code and tests changed across 360 files in 60 commits, mostly in search. per-app breakdown → [code change count](wiki:agents/search-product-misc/jobs/2026/11/21/2231-mwg-code-change-count/code-change-count.html)
```

A bullet with three facts, bad (#vent-dev p3, its prod bullet with the label cut) and then good (that bullet with a nested bullet for each further fact).

```markdown
- 43,070 calls went through. Vent turned away 341 B2 uploads as busy, but each was retried within the same call, so nothing was lost. There were also 3 calls with no key and 2 failed storage-check calls.
```

```markdown
- 43,070 calls went through, and none was lost.
  - Vent turned away 341 B2 uploads as busy, and each was retried within the same call.
  - 3 calls had no key, and 2 storage checks failed.
```

Is the setup right, bad (d4 blind run of 11-22, ch_3a8aad9b) and then good (that post as one table, as c225 asks).

```markdown
Agents get skills from three places, and only the first is this repo.
- Each skill is a folder with a SKILL.md under `skills/`, 28 in all, plus `resume-paused-sessions` in `legacy/prime/skills/`.
- websearch, aside-browser, board and wiki also ship Python code that loads into every agent's kernel.
- `install-manifest.json` links each skill into `~/.prime/agent/skills/<name>`, and agents read skills from there.
```

```markdown
it's set up right, and agents get skills from three places.

| piece | where | who loads it |
|---|---|---|
| 28 skills | `skills/` in this repo | prime-sync links them into `~/.prime/agent/skills` each minute |
| built-ins such as edit and goal | the Prime install | Prime at start |
| skills an agent saves | `sieu-n/prime-shared-state` | the harness sync, none today |
```

A yes or no question, bad (d4 blind run of 11-22, ch_b1232423) and then good (that post cut to the fact he asked for).

```markdown
Yes, it's on the main branch, and it still matches origin/main.

Both moved to a newer commit in the last few minutes, probably from the every-minute sync from GitHub, so recheck right before you ship.
```

```markdown
Yes, it's on main, and it matches origin/main.
```

Several questions in one post, bad (#dev-api-portal p10, cut to its first lines, under his p6, which asked why a call returned 202 and whether that had changed) and then good (#dev-api-portal p55, cut to three of its bullets, after he asked again in p52 whether a plain call used to answer at once, when that changed, why, and how it is now).

```markdown
Scalar Test now sends max_pages=1, so list reads answer right away on staging. Prod gets it at the next promote.
- [x] Only the 40 paged list reads were job-based, because Scalar left max_pages unticked and started a 10-page job.
```

```markdown
Yes, a plain call used to answer at once, and it changed on 09-21.
- On 09-21 [this commit](https://github.com/sieu-n/auto-sns-agent/commit/18a7434532c3b9d3085e39e26b779d7534c5a9ff) swapped `pages` (1 to 5 inline) for `max_pages`, unlimited by default, and anything but 1 became a 202 job.
- It came from your "DON'T CAP IT AT 5 pages, make it unlimited ... ALWAYS ... rename pages as max_pages".
- Today user_feed?handle=nike with no max_pages still answers 202 on prod and staging.
```

A list of options, bad (d4 blind run of 11-22, ch_a875dc52 p2) and then good (written for this case on 11-22, after the owner's #sw-factory-build p97).

```markdown
They split it two ways: snooze hides the task until later, and a reminder pings you while it stays visible.

- Gmail, Linear and Asana snooze to presets like tomorrow or next week, then put the item back on top.
- Linear brings a snoozed item back early when someone comments on it.

My pick is Linear's way.
```

```markdown
I'd copy Linear's snooze, because a comment brings the task back early, so nothing waits on a stale date.
- you snooze a task to Monday, a teammate comments Friday, and it's back on top Friday
- for us that's a snooze on each task card that a new comment cancels
- Things' start date would keep a task out of Today, which helps one person more than a team
```

Data from a file or log, bad (dm_blind-reactions-11212039433x p4) and then good (ch_0af55d83 p3).

```markdown
Here's your question as it sits in that file now:
- `{"t":"post","post":{"author":"owner","text":"where does the chat server keep a room's posts?","id":"p2",...}}`
```

```markdown
one row per post in the `posts` table of `~/.pi/agent/chat/chat.sqlite`, written by `apps/chat/server/post-log.ts:192`
```

A duty or sweep result, bad (dm_fable-auditor p14) and then good (that post in his words, after his p15 and p16).

```markdown
One new thing since the last sweep, for agent factory.
- agent factory d4 "Owner style reaches every agent" keeps flipping. blind_follow_pct read 90% at 17:13, met target at 19:55 and read 90% again at 06:45 KST.
```

```markdown
a fresh test agent broke one of your writing rules again this morning, after following them all last night. agent factory is finding which rule and why.
```

The owner asked for rule 11 on 11-20 in #sw-factory-build, after agent factory listed Hey, Superhuman, Gmail and Linear in one line each: "Superhuman's "remind me if no reply" intereseting can you elaborate? 이런거 말할떄는 가장 흥미로운거 하나는 제대로 설명해야지^^" (p97).
A list of options looks like this.

```markdown
a few apps do this, and Superhuman's is the one worth copying
- Superhuman's "remind me if no reply" lets you send a mail and pick "remind me in 3 days if nobody answers"
  - a reply that lands first drops the reminder, and otherwise the thread comes back to the top of your inbox
  - for us, an agent's ask to another agent or to you could carry it, so a stalled thread pops back into Later on its own
- Slack has "remind me about this" on a post, at a time you pick
- Gmail snoozes a thread until a time
```

## When the owner corrects how agents write

A rule about how agents write or behave holds for every agent, so it goes into this skill and the comm role text, never only into one agent's memory.
The owner asked "at a meta level will these messages be conveyed to you and be fixed ?" on 11-20 (#sw-factory-build p107), after agent factory had saved p97 only to its own memory.
He drew the line in p110: a request about one product or scope goes to that agent's memory and wiki, and a general one, such as coding standards or harness-level decisions, changes the skills.
A skill that a lesson adds or removes goes through the steps in the refine-harness skill's "Adding or removing a skill", a commit plus `sw skills adopt` or `sw skills remove`, so `sw skills check` stays clean (#sw-factory-build p193).

1. Any agent that gets such a correction saves it to its memory for its own posts and brings it to agent factory, by a tag in a channel or an agent message from a DM (`platformFeedbackStep` and `memoryStep` in `packages/pi-host/src/durable/agent-profile.ts`).
2. Agent factory's comm thread hands it to its work thread as a task, with his words and the post id.
3. The work thread adds the rule, with his words, to "How agents should write in a room" above and to the comm role text (`slackPostStep` or the step it fits), and pushes the pi-host sha for release.
4. It runs a blind fresh-session check for that rule, as the next section says, and records the result.
5. The agent factory duty "Owner style reaches every agent" (`apps/chat/scripts/duties/owner-style.ts`) reads each day's owner style notes from `~/work/owner-style/notes.json`, counts the ones this text holds and reruns their blind checks, and its job fixes each miss.

## Reactions and threads

The owner wrote on 11-20 in #sw-factory-build: "시작하면서 눈까리 붙였으면 끝났을 떄 떼야지 / 체크도 남발하지 마 제발 the final outcome should ALWAYS act like a Slack thread".

1. An agent puts 👀 on a post when it starts on it and keeps it on while that post's work runs, through a first reply, and takes it off in the turn that posts the result or makes the last edit.
   A post answered in full in one turn, such as a quick question, gets the answer and no 👀, the way a person in Slack just replies, so 👀 always means work still runs.
   Until 11-21, 👀 came off with the first reply, and in the owner's p128 trace his #dev-app-search-prospect p14 then showed no mark for 27 min while the work ran ([message flow example](wiki:domains/devops/sw-factory-threads/message-flow-example.html)).
   His p75 words, "끝났을 떄 떼야지", ask for 👀 to come off when the work ends, so it now stays until then.
2. The reply is the outcome, so once its work ends a post the agent replied to keeps no emoji of the agent's, and ✅ goes only on a quick ask where a reply would add nothing.
3. A post that a reaction answers, such as "ok thanks", gets that one reaction and no post.
4. A result posts as a reply in the thread of the post it answers, never as a new post in the channel.
5. A result that comes later, in a work thread's report, names its post with tell_owner's `reply_to`, and apps/chat puts it in that post's thread and sets `answers` (`repliedPost` in `apps/chat/server/reactions.ts`).
   It quotes nothing from his post, because a `> ...` quote is how a chat with no threads marks an older ask, and in a room the post still lands in the thread of his newer post.
   On 11-21 in #dev-app-search-prospect the comm thread answered his p9 "is our API serving?" after his newer cost ask p11, opened with "> is our API serving?" as the role text then said, and set no `reply_to`, so the answer sat under p11 and he wrote "slop slop slop" (p33).
   A post with no `reply_to` now goes to the one post its round's other calls name, such as `set_emoji` putting 👀 on or taking it off, or `mark_message` completed, and a resend after a refused post goes where the refused one was aimed (`markedPost` in `apps/chat/server/rooms.ts`).
6. A follow-up in a thread the agent already worked on, such as "how does it work?", gets its answer within a minute from what the comm thread holds, the thread so far and the earlier report and page, with a mermaid diagram when the flow fits one and a real example such as a saved row (c52, c132).
   The work thread checks what still needs proof, 👀 stays on, and an edit confirms or corrects the answer, with no list of the checks (c234).
   In the trace, p16 "데이터가 & flow가 정확하게 어떤식으로 구성되어있어?" got only a checklist, and its first finding came 5.6 min later.
7. The work thread steers the job that did the earlier work when it still runs, and otherwise starts one job seeded from that job's findings, never a fresh round of research jobs, because p16 started 3 new jobs that read again what p14's jobs had found.
8. A job that writes a page from other jobs' findings starts after those jobs report, because p14's writer started beside the researchers, sat idle and exited with no reply.
9. No code sets or clears an agent's reaction for it (c210), so these rules live in the comm role text and the blind run checks them.

## Where reply behavior lives

Put behavior in code defaults and the tools' own text first, and never in a reminder (c130).

| What | Where |
|---|---|
| Comm thread role text, DM and group | `packages/pi-host/src/durable/agent-profile.ts`, `slackPostStep` and `richPostStep` |
| Refusals and notes on a comm post | `packages/pi-host/src/durable/comm-guard.ts`, run from `prime-chat.ts` |
| The look before a screenshot is posted | `shotLine` in `packages/pi-host/src/durable/agent-profile.ts` for the work and comm roles, with the log of opens in `packages/pi-host/src/durable/shots-opened.ts` |
| The owner's image as a file path on a comm thread's hand-over and on a job brief that names his post | `withPostImages` in `packages/pi-host/src/durable/rlm.ts` with `post-images.ts`, which asks apps/chat's `POST /api/threads/:id/post-images` (`apps/chat/server/post-images.ts`); it adds one line and checks nothing |
| When a post runs long | `longReply` in `legacy/prime/user-history/src/shared/reply-lint.ts`, loaded from the live :5182 release (`release-chat.mjs`), which counts words without list markers, with a room's cap of 120 from `ROOM_LONG` in `packages/pi-host/src/durable/room-post.ts` |
| How a post is stored and which owner post it answers | `apps/chat/server/group-rooms.ts` and `rooms.ts`, `RoomPost.answers`, set from the call's `reply_to`, else the post its round's closing calls name, else the turn's post |
| When 👀 comes off | `packages/pi-host/src/durable/agent-profile.ts`, `workSteps` |
| How posts stack and show what they answer | `apps/chat/web/src/pages/channel/rows.ts` and `MessageRow.svelte` |
| Prime chat tone | `config/AGENTS.md` rule 5 and the chat brief guidance |

A comm thread's prompt also carries Prime's whole VP chat brief, so a room rule that differs from it says in the role text that it replaces the brief's line.
To see what a live comm thread got, read its newest `pi.system` entry from `~/.prime/agent/pi-host/durable/threads/<thread>.sqlite`, or run `scripts/prompt-parity.mjs`.

## A behavior change is done when a blind fresh session behaves

Unit tests prove the text and the guard, but only a fresh agent shows whether the model follows them.
A test of role text or prompt steps finds a step by its text, never by its index or number, so a role-text edit that adds a step breaks no test, as `for-me.test.ts` did on 11-20 when the For list step moved from 5 to 6 (37605a62).
So a change to how agents write is done only when a blind fresh session, given the owner's real kinds of asks with no steering, replies like the ideal pairs (c84).
A new param on an agent tool gets the same check: its tool and param text say when to use it with a concrete case, such as `place: ["jobs","tools"]` when a job said something you can't name, and a blind fresh agent must pick it unprompted, since on 11-21 three agents ignored `place` until 84469deb added that case (c210).

1. Write the ideal replies first, as before and after pairs from real posts, before you change any prompt.
2. Change the code defaults and tool text, test them, push to sieun-pi main, and release apps/chat and pi-host on every box.
   Only agent factory's work thread runs `scripts/install-pi-host-box.mjs`, because it warns the running jobs, restarts pi-host-relay and checks the release live, and on 11-23 a job's own install of bf752a7a restarted pi-host with no warning, voided a blind run and left the relay on the old release.
   Any other thread sends agent factory the pushed pi-host or pi-rlm sha with one line on what it changes and what could break.
   A push of `config/AGENTS.md`, or a saved edit of it or of `config/settings.shared.json` in the metal shared checkout, is in every new session's prompt within a minute, so tell the owners of running blind runs the minute it lands, and they mark or rerun the runs that straddle it.
3. Run `node apps/chat/scripts/blind-replies.mjs --out ~/work/<job>/blind-runs.jsonl` against live :5184, and `node apps/chat/scripts/blind-reactions.mjs --out ~/work/<job>/reaction-runs.jsonl` for reactions and threads.
   For lists, run `blind-replies.mjs --set lists --cwd /home/sieun/src/sieun-pi`, which asks for a multi-result check and a one-line answer.
   For a list of options (rule 11), run `blind-replies.mjs --set options`, which asks what other apps do for a feature.
   For a checklist (rule 5), run `blind-replies.mjs --set checklist --cwd /home/sieun/src/sieun-pi`, which asks for several checks before a ship and a yes or no question.
   For a natural checklist in a DM and a channel with a pick before any question (owner p54), run `blind-replies.mjs --set natural`.
   For 👀 until the work ends, a follow-up answered within a minute and the jobs a follow-up starts, run `node apps/chat/scripts/blind-follow-up.mjs --out ~/work/<job>/blind-runs.jsonl`.
4. The script makes a `test: true` agent and channel, posts the asks as the owner with no hint about format, and checks each answer for one post, no table, no labels, for a plain reply the room's lengths (120 words, no sentence over 35), and with `--set lists` for a one-line answer over a task list, and for one short line.
   With `--set checklist` it checks that the first version opens with a natural sentence, narrates no plan of the agent's own and holds no open `- [ ]` item (c234), and that the last version opens with a one-line answer, which a later edit may fill in, and that this answer calls nothing all clear over uncommitted files it lists (rule 1).
   `--set natural` runs the same first-version checks in a DM and a channel, plus no bare topic label, a pick with every question and no line of 3 sentences, and `apps/chat/scripts/natural-checks.test.mjs` holds the owner's praised post and p51, p55 and p158 as its cases.
   For a first reply within about a minute (rule 5, c224), run `blind-replies.mjs --set promise` and `--set natural`, whose asks need a hand-over, and `blind-reactions.mjs`: each fails a run whose first post comes more than 180 s after the agent's first reaction or post, so 👀 alone until the result fails. The clock starts at the agent's first sign, since a wait for a model account before its turn is not the agent's.
   In real rooms agent factory's duty d1 counts the same thing every day as `no_first_reply_3min_24h` (`apps/chat/scripts/duties/relay-posts.ts`), with the posts that only waited for a model account counted apart.
   For several questions in one post (rule 1, #dev-api-portal p52), `--set promise` also asks whether symphony's agent runner used to fail over to another SSH host, when that changed, why, and how it works now.
   It fails a reply whose first line does not say whether, that leaves out the date, the cause or how it is now, or that puts how it is now ahead of when and why (`questionChecks` in `apps/chat/scripts/natural-checks.mjs`, with p10 and p55 as cases in its test file).
   A check that reads wording by a word list can fail a right reply, so the script sends each such fail to a reader, one Opus 5.5 call that reads the reply against the rule and his words (`confirmFails` and `READ_RULES` in `apps/chat/scripts/natural-checks.mjs`). The fail counts only when the reader says the reply breaks the rule, and the ask's line in `--out` holds what the reader said under `read`. A check that counts stays in code (`apps/chat/scripts/blind-checks.mjs`).
5. Read every reply yourself against the pairs, because tone is a judgment the script cannot make, and take a shot of the thread pane.
6. Record each run's pass or fail with its replies in the job's wiki folder.
7. On a fail, change the code defaults or the tool text and run again with a new agent, until a run passes.
   Read the failed reply against his words first. When the reply is right, the check is wrong, so fix the check and run `node apps/chat/scripts/blind-regrade.mjs ~/work/owner-style/runs/*/<set>.jsonl` to see what the changed check does to the stored replies before you ship it.
   When the reply breaks the rule, count how often that check failed in the stored replies on the live role text before you change the text, and count again over the new runs. One passing run alone shows no change: from 11-25 to 11-29 a fresh agent passed 174 of 179 asks with nothing changed, so five asks in a row pass 87% of the time on an unchanged text (`~/work/agent-duties/returns-261129/owner-style.md`).

Never steer the test agent, never tell it it is a test, and never reuse an agent that saw an earlier run, because each of those makes the run no longer blind.
Any walk on live :5184 that needs an owner send, blind or not, makes its own agent and room with `test: true` (`POST /api/agents`, `POST /api/rooms`) or runs the fixture, never types into a real agent's DM, and archives them after the walk, because on 10-29 a walk's probes in dm_vent became owner posts that vent answered as his asks. A test agent writes wiki pages only in its own `agents/<slug>/` folder, which its archive removes, and the server answers 403 to any other wiki write it makes (`apps/chat/server/wiki/routes.ts`), because from 11-21 to 11-25 blind test agents left 15 curated pages under `projects/symphony-orchestration/`.
