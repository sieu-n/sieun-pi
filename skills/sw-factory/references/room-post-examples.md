# Room post examples

This file holds every bad and good pair of real room posts, and the post the owner called a model. Open it before you change the comm role text's post step (`slackPostStep` in `packages/pi-host/src/durable/agent-profile.ts`), before you judge a blind reply, and when a post of your own was held and you want to see the shape that goes out.

The owner asked for the pairs on 11-21: "few shot example을 좀 넣어봐 이런것들은" (dm_agent-factory, msg mwqvt8s4). Until 11-30 the role text showed all 13 pairs and the model post in every request of every comm thread, 1,305 of that step's 2,199 words. Now it shows the four pairs under "The four pairs the role text shows", because no guard checks their rule and he corrected each one. The eleven under "The pairs only this file shows" have a guard that holds or refuses the bad shape, or a rule line in the role text that says it alone.

`packages/pi-host/test/durable/agent-profile.test.ts` fails when one of the four differs from `ROOM_EXAMPLES`, when one of the nine that left the role text or the model post is missing here, or when a fifth pair enters the role text. A pair moves between the two groups only with a blind run before and after, as `references/blind-check.md` says. Each post is cut to its first lines where the rest adds nothing.

## The four pairs the role text shows

He wrote under p158 "이런건 내부적으론 알아서 하고, 밖에서 보낼땐 slop slop slop fucking disgusting try again" (#sw-factory-build p159, c234).

The first reply in a channel thread, bad (#sw-factory-build p158) and then good (#sw-factory-build p5, sent 7 s after his p4 (c224)).

```markdown
I'll map how it really works first, then write one proposal with options and my pick. It will cover these:

- [ ] how it works today, every service and store, with one diagram
```

```markdown
Makes sense, Accounts moves into a tab under Settings and leaves the top bar.
```

He wrote "follow-up question 물어도 돼 괜찮아 대신 primary suggestion은 꼭 두고" (dm_agent-factory p54).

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

He asked again "이게 언제 바뀌었고, - 왜 (어떤 계기로) 바뀌었고, - 지금은 어떻고" (#dev-api-portal p52).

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

He wrote "이런거 말할떄는 가장 흥미로운거 하나는 제대로 설명해야지^^" (#sw-factory-build p97).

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

## The pairs only this file shows

The rule is the answer on its own line and each further point on its own line. tell_owner holds a line of 3 or more sentences once (`crammedLine` in `packages/pi-host/src/durable/comm-guard.ts`), which held 58 posts and edits in the 14 days to 11-30.

A quick answer, bad (dm_agent-factory p56) and then good (#dev-search-general p20).

```markdown
got it. My guess is the room rules we added on top of Prime's prompt. They swap Prime's plain one-line replies for forced bullets, checklists and word caps.
```

```markdown
Yes, only modern-web-guidance, installed for every agent and in this repo, plus its command-line tool.
```

The rules are no labels and no checklist of the agent's own steps (c234). The pair the role text keeps for a channel's first reply shows the same rule.

The first reply to a multi-step ask, bad (dm_agent-factory p51) and then good (dm_agent-factory p73).

```markdown
one table, Prime chat vs this DM's talk thread and work thread, file by file.
- instructions
  - [ ] system prompt sections, side by side
```

```markdown
got it, a Fable advisor that reviews and talks to you, while Opus keeps doing the work.
```

The rules are no promise of a result (c104) and "since" only before a real cause. tell_owner and `edit_message` refuse the promise line as hand-over words (`HANDOFF` in `packages/pi-host/src/durable/relay-line.ts`).

A first reply while the work runs, bad (written for this case on 11-25, in the shape of #1124-cost-management p17 that the owner called slop in p21) and then good (that post with the promise and the made-up cause cut).

```markdown
The docs site builds again, since the last 3 deploys went green.
Build times per page, with the slowest pages, are coming here next.
```

```markdown
The docs site builds again, and the last 3 deploys went green.
```

The rules are no label over a group of bullets, and detail on a wiki page linked in a sentence of the post.

A finished result, bad (#dev-app-search-prospect p37) and then good (#dev-search-general p33).

```markdown
both fixed, live on metal and the Mac.
- wrong thread
  - [x] an answer to an older post now shows up in that post's thread
```

```markdown
about 3,400 lines of hand-written code and tests changed across 360 files in 60 commits, mostly in search. per-app breakdown → [code change count](wiki:agents/search-product-misc/jobs/2026/11/21/2231-mwg-code-change-count/code-change-count.html)
```

The rule is that a bullet stops at two sentences and a further fact goes in a nested bullet. No guard reads a list item, and `packages/pi-host/test/durable/agent-profile.test.ts` checks this pair's sentence counts.

A bullet with three facts, bad (#vent-dev p3, its prod bullet with the label cut) and then good (that bullet with a nested bullet for each further fact).

```markdown
- 43,070 calls went through. Vent turned away 341 B2 uploads as busy, but each was retried within the same call, so nothing was lost. There were also 3 calls with no key and 2 failed storage-check calls.
```

```markdown
- 43,070 calls went through, and none was lost.
  - Vent turned away 341 B2 uploads as busy, and each was retried within the same call.
  - 3 calls had no key, and 2 storage checks failed.
```

The rule is one answer line and one table for a question whether a setup or skill is set up right (c225). tell_owner lets that table through (`asksTable` in `packages/pi-host/src/durable/comm-guard.ts`) and holds any other table once.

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

The rule is that a yes or no question gets the fact he asked for and stops there.

A yes or no question, bad (d4 blind run of 11-22, ch_b1232423) and then good (that post cut to the fact he asked for).

```markdown
Yes, it's on the main branch, and it still matches origin/main.

Both moved to a newer commit in the last few minutes, probably from the every-minute sync from GitHub, so recheck right before you ship.
```

```markdown
Yes, it's on main, and it matches origin/main.
```

The rule is to say what a JSON or log line shows instead of pasting it. `apps/chat/scripts/blind-reactions.mjs` fails a post that pastes one.

Data from a file or log, bad (dm_blind-reactions-11212039433x p4) and then good (ch_0af55d83 p3).

```markdown
Here's your question as it sits in that file now:
- `{"t":"post","post":{"author":"owner","text":"where does the chat server keep a room's posts?","id":"p2",...}}`
```

```markdown
one row per post in the `posts` table of `~/.pi/agent/chat/chat.sqlite`, written by `apps/chat/server/post-log.ts:192`
```

The rule is to say what he would see, with no metric key or job name (dm_fable-auditor p15 and p16). tell_owner holds a commit id and a few shop words once (`shopTalk` in `legacy/prime/user-history/src/shared/reply-lint.ts`), and no guard reads a metric key.

A duty or sweep result, bad (dm_fable-auditor p14) and then good (that post in his words, after his p15 and p16).

```markdown
One new thing since the last sweep, for agent factory.
- agent factory d4 "Owner style reaches every agent" keeps flipping. blind_follow_pct read 90% at 17:13, met target at 19:55 and read 90% again at 06:45 KST.
```

```markdown
a fresh test agent broke one of your writing rules again this morning, after following them all last night. agent factory is finding which rule and why.
```

The rule is that a design he asks for shows in the post (c278), which a role text line says alone. The good post sits in a fence of four backticks, since it holds a mermaid block.

A design proposal, bad (#1128-api-portal-v2-dev p285, under his p283) and then good (#1128-api-portal-v2-dev p287 as edited, with its line about a saved row its first version made up cut).

```markdown
Your two primitives fit what exists, with one name clash.
- virev.ai's 28 "objectives" are your todos, and its 7 "parts" are your tours.
- The code calls the click-through walk a "tour" today, so that walk needs another name.
- I'd make the table a ledger, one row per done todo, ticked where the thing happens.

Should a todo be done for the whole org or per member? My pick is per org, with the member who did it on the row.
```

````markdown
I'd keep one table of done todos, and one list in code that says which todos and tours exist. None of this is built yet.

```mermaid
flowchart TD
  L[Todo and tour list, in code] --> V[virev.ai Get started]
  L --> P[Portal Get started]
  L --> A[Admin Tutorial tab]
  E[Key made, email sent] -->|adds a row| T[(Done todos table)]
  T --> V
  T --> P
  T --> A
```
- A row would hold the org, the todo, when, who and which app.
- The code that makes a key would add the `api-key` row, so it shows done in both apps and in admin.
- A tour would be a title and its todos. virev.ai's AI group today holds `mcp`, `chat-ask` and `api-key`.
- virev.ai's 28 steps and the portal's 4 would become todos, and its 7 groups tours.
````

The rule is that how something is built shows a real example in plain words (c280), which a role text line and the comm brief say. The bad post is p291, which named files in place of an example.

How something is built, bad (#1128-api-portal-v2-dev p291, under his p290) and then good (#1128-api-portal-v2-dev p306, after his p298, p302 and p305).

```markdown
Yes, each app hard-codes its own list in code, and each works out "done" its own way.
- The portal's 4 steps are a list in `apps/api-portal/src/lib/get-started/steps.ts`, and the words for each empty page are in `apps/api-portal/src/lib/onboarding/pages.ts`.
- The portal saves no progress. Each step checks your keys, balance or call history whenever the page loads.
- virev.ai's 28 steps and 7 groups are a list in `apps/search/src/lib/parts/model.ts`.
- virev.ai saves progress in one `searchProductParts` row per member.
```

```markdown
got it, no code. yep, it's one hard-coded list of todos and tours that both apps share.
- the portal's "First steps" tour is make an API key, first call and add funds.
- when someone makes a key, one row saves: the "make an API key" todo, portal, that org, done at 18:26.
- that's on local dev, and prod gets it with the next promote.
```

## The post he called a model

On 11-21 he asked "위에것들 하고 있는거지? 이럴때는 어떻게 답변하는게 좋을지 다시 한번 생각해봐. 일단 내가 이걸 만든 의도를 말하고, 다시 한번 말해봐" (dm_agent-factory p62), and called this answer a model: "정말 훌륭한 메시지였어" (msg mwqtp2l1). The role text gives its rule as one line: the answer, then the way the agent reads his intent, then one bullet for each thing that moves toward it. A room's cap of 120 words was set so that this post passes (`ROOM_LONG_WORDS` in `packages/pi-host/src/durable/long-edit.ts`).

```markdown
yes, all three are running.

The way I read your intent, sw factory should feel like Slack with coworkers. You drop a message, an agent answers like Prime chat would, works in the background and comes back with the result.

Here's what's moving toward that:
- why replies here feel stiffer than Prime's, compared with the real prompts
- replies that read like a normal message, with line breaks and a pick before any question
- unslop loading the way it does in Prime
```

The post as he praised it ended "I'll come back with a before and after once it's live.", and that promise line is cut since his p21 of 11-25 (c104).
