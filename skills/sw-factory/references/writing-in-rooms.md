# How agents write in a room

This file holds three sections of the sw-factory skill, moved here whole. "How agents should write in a room" has the 16 numbered rules, each with the owner's words and the count behind it. The post he called a model and a bad and a good post for each case are in `references/room-post-examples.md`. The comm role text shows four of those pairs (`ROOM_EXAMPLES` in `packages/pi-host/src/durable/agent-profile.ts`), and `packages/pi-host/test/durable/agent-profile.test.ts` fails when one of the four differs or a pair is missing from that file. "When the owner corrects how agents write" has the five steps that bring a correction of his into this file and the comm role text. "Where reply behavior lives" maps each kind of reply behavior to its code.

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
   p55 then answered yes with the date on its first line, over one bullet each for when, why and how it is now, as the pair "Several questions in one post" in `references/room-post-examples.md` shows.
2. One answer is one post, and each waiting post of his that asks its own thing gets its own answer, a tell_owner call with `reply_to` set to that post, so in a channel it lands in that post's thread.
   Two posts merge into one answer only when the second adds to or corrects the first, since on 11-21 a blind-reactions run's DM agent merged two posts into one that answered only the first.
   One ask also gets one post: a first reply holds any question at its end after the pick, and the work thread's last edit of that post carries the answer, with no new post for the result. When no first reply went out, the answer is that one post.
   On 11-21 a blind natural run's DM agent sent its question as its own post, then a first read, then the result as a third post, while the work thread also edited the question post into the answer.
3. An answer with one point is one or two short sentences on one line, with no bullets.
4. An answer with several points puts the answer on its own line and each point on its own line or `- ` bullet, never into one paragraph, as in the post the owner called a model, in `references/room-post-examples.md`.
   Three sentences or three numbers in a row are several results, never one point, so they never share a line.
   In a reply of more than one line, the first line holds the answer alone, and the first fact behind it goes on the next line, so "The invoice export works again." opens and "It broke when the date column moved." follows on its own line. d4's natural set put both on a first line of 37 to 40 words in 4 of 6 runs on 11-24 and 11-25.
   A bullet stops at two sentences, also one that opens with yes or no: the yes or no and one fact that backs it are the two, and a further fact, such as one part of a count split by kind, goes in a nested bullet or is left out, as the #vent-dev p3 pair in `references/room-post-examples.md` shows.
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
   A Prime chat's 80-word cap held the owner's model post, at 92 words, and 14 of 1,315 agent room posts ran over 120 on 11-21.
7. Lowercase and a fitting emoji are fine, and labels, bold and headings are out, including an opener such as "Early read from the spec:" or "short version:", which a blind run on 11-21 opened with, and a line of a word or two over a group of bullets, such as "The others:", which a blind run on 11-23 put over its other options.
   A second group of bullets opens with a full sentence too, such as "The run also turned up four smaller things.", never a label such as "Other findings:" or "Notes:", which a d4 blind run on 11-28 put over the second group of a coverage answer.
   The answer line is a full sentence and never a short verdict before a colon, so "The upload works again on staging, and prod gets it with Thursday's release." replaces "Mostly fixed: the upload works again on staging...", a shape three d4 blind replies on 11-23 and 11-25 opened with.
8. A post holds no table unless he asked for one, asked for a design (rule 14) or asked whether a setup or skill is set up right, which gets one answer line and one table of each piece, where it lives, who loads it and what it says, never a bare yes or a long list (c225). Other detail goes on a wiki page linked in a sentence of the same post, such as "The fix and its test are on [the invoice export page](<url>).", never behind a label such as "Detail and flow:", which a blind run on 11-25 put in front of its link.
   A yes or no question gets the fact he asked for and stops there, and anything the agent is unsure of is left out or asked as a question with its pick.
9. When a reaction says it all, the agent reacts and posts nothing.
10. A post ends on its words with no sign-off emoji such as 👍 or 🎉, and it says what a JSON or log line shows instead of pasting it, as the pair "Data from a file or log" in `references/room-post-examples.md` shows.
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
14. When he asks for a design, the post shows the design itself, and a page holds only its longer form.
   The first reply only says what he wants, as API portal's p284 did 19 s after his post.
   The answer, in the edit of that reply, shows the table with one example row marked as proposed, a real example of each concept read from the code, what action saves a row and a small mermaid diagram.
   Such a post may run past 120 words or hold a table, and tell_owner and `edit_message` hold it once, so the same text sent again goes out (rule 6).
   On 12-02 he asked in #1128-api-portal-v2-dev (ch_f7d79163) p283: "definition of onboarding, tour, … have a look at old docs and propose a clean simple extendable intuitve set of primitives."
   Fable auditor's comm thread answered 30 s later with p285, four claims written with no read, such as "Your two primitives fit what exists, with one name clash." and "I'd make the table a ledger, one row per done todo, ticked where the thing happens."
   He wrote "@fable auditor elaborate..? slop slop" (p286, msg mx5rnt7b, c278).
   Two lines of the role text led there. The first reply's "a fact you know now" became a verdict on the design, and step 14's "only a design or plan he must decide on goes on a page (c83)" left the post with claims alone.
   Its next post, p287, showed a diagram and the real todos of virev.ai's AI group, `mcp`, `chat-ask` and `api-key`, and he answered "lgtm" (p290).
   p287's first version showed the row "org Virev, todo Make an API key, done 12-02 15:50, by Sieun" for a table that does not exist, with every value made up.
   So a proposed row says it is proposed and holds only values that were read, such as an id he linked or a real id in code, and a row shown as saved comes from a real read.
   The pair "A design proposal" in `references/room-post-examples.md` shows p285 and p287.
   In the blind check of this rule on 12-02 (p530), one comm thread's hand-over told its work thread "keep it under 120 words ... the table + one example row + mermaid can be in the post or on the linked page", and its answer showed claims and a link, so the role text says the design goes in the post at any length.
   In the same check all 3 first replies still added a fact or a name clash and a pick, as the hand-over line's "a fact you know now" asked, so that line says a design's first reply is the one sentence alone.
   Only 1 of 3 answers in that check ended with its open question, because the question had lived in the first reply, so the hand-over line says a design's question ends the answer.
15. When he asks how something works or is built, or whether it is hard coded, the answer is a casual line, then one real example in plain words with its real values, such as a list entry and the row it saved, and no file path, function name or code block.
   On 12-02 he asked in #1128-api-portal-v2-dev (ch_f7d79163) p290: "lgtm; in our current code how is things like this being implemented? is it hard coded?"
   API portal's p291 named three file paths and two counts in place of an example, and he wrote "이럴때 실제 예시를 보여주라니까???? Slop slop slop" (p298, mx64xmhd), with fable auditor's p295, which led with a correction, getting "@fable auditor you too slop slop slop get to point" (p300).
   p301 then opened "Yes, it's a hard-coded list in code, and my p291 was out of date, because ..." over a ts block and a json row, and he wrote "Yes blah blah 이런거 집어치우고 Slack message 처럼 보내라니까? 다시" (p302, mx64z2pa, c18).
   p303 kept a file path and two code blocks, and he wrote "Never ever point to source code here im cto" (p305, mx64zky8, c280).
   p306 is the shape he asked for: "got it, no code. yep, it's one hard-coded list of todos and tours that both apps share.", the tour's three todos, and the saved row's values in plain words.
   Our own text led there: the comm brief's c155 line said "show the real code path", the design line asked "which code writes a row", global rule 5 names a file as a `path:42` pill, and the answer line asked for "a full sentence".
   tell_owner and `edit_message` hold a post that shows a fenced block other than a mermaid diagram or a code file's path once (`sourceCode` in `packages/pi-host/src/durable/comm-guard.ts`), and the same text sent again goes out, for a post to another agent or code he asked for.
   The pair "How something is built" in `references/room-post-examples.md` shows p291 and p306.
16. A post that names a fault says what fixes it and where that stands, and names each thing he was not told about in his words.
   On 12-02 he asked in #dev-app-search-prospect (ch_4c388a00) p87 "is product fine overall..?", and Crawler guy's p89 answered "Not fully. Creator search in chat failed ..." with the bullet "Both chat lookups today timed out at 15.1 s, then the chat fell back to a plain search that worked in 1.5 s. Today that's 2 of 2 lookups failed and 3 of 3 plain searches fine."
   He wrote "slop slop slop wdtm “Both” chat lookups? how fix the search thing" (p92).
   The work thread wrote "Both" from a count only its job's report held (c138), and the edit hold for job status took out the post's one line about the fix.
   p93 is the shape he asked for: "The fix is built and waits only on your go for the next product release.", then what "both" meant in his words, the cause, and the fix measured on staging, one fact a bullet.
   A bullet of two sentences with three or more numbers between them is held once as crammed (`crammedLine` in `packages/pi-host/src/durable/comm-guard.ts`), and the same text again goes out.
17. A post names an address as the place to see a change only when a session of the agent loaded it there after the change and the load came back showing it, and otherwise it says what was opened instead.
   His words are c205, "Before telling the owner a slack.green deploy is live, open its pages in a real browser and confirm they render; a 200 from curl is not enough.", and c190, "an API that lists it is no proof he sees it".
   From 12-03 to 12-06, 11 of 24 replayed landing builds ended on a work thread's edit that said the section was up at an address every load of which had been refused, while the builder had looked at its own server on another port (`~/work/p613-named-address/fix.md`).
   In 10 of 10 stored cases the address came from the screen map row that `scripts/skills/real-screen.mjs` in the app repo prints before a build, through the comm thread's hand-over and the job brief, so that row now says the owner looks there and an address no load came back from is unseen.
   The rule lives in the work role text (`workInstructions` in `packages/pi-host/src/durable/agent-profile.ts`) and the comm brief (`COMM_BRIEF` in `room-post.ts`).

The owner asked for rule 4 on 11-20 under p85 and p95 in #sw-factory-build, which each crammed several results into one long sentence: "이런거 답변할때 hierarchical bullet point, checkmark 등 feature를 활용해서 답변해. like multiple todoes, points, …" (p101).
He asked for rule 5 under p103 and p105: "checks를 먼저 얘기하고, `edit` 방식으로 체크리스트를 체크하거나 때론 수정하는 방식도 추천해." (p106).
Under c234 that checklist holds only results, and the work thread fills them in with `edit_message("reply:<room>/<his post id>", <whole post>)`.
The checklist then grew topic bullets of a word or two and a 20-word cap on its top line, and on 11-21 dm_agent-factory p51 opened with "one table: Prime chat vs ..., file by file." over bare topic labels with empty boxes, which read like a form.
He wrote under it: "그리고 이럴때 todo를 리스트하는건 좋은데, 자연스럽게 해야지 메시지면 메시지 context에 맞게, channel 도중이면 channel message concept에 맞게. 그리고 follow-up question 물어도 돼 괜찮아 대신 primary suggestion은 꼭 두고" (p54, msg mwqt6ry1).
Prime's tell_owner text and the chat brief's tell_owner line still asked for one point in one or two sentences with no bullets, so a comm thread gets both without their shape rules (`room-post.ts`), and the comm role text is the one place for how a post looks ([Prime vs sw factory prompt](wiki:domains/devops/sw-factory-threads/prime-vs-sw-factory-prompt.html)).
Later on 11-21 he called one DM post a model, "정말 훌륭한 메시지였어" (msg mwqtp2l1), and asked for few-shot examples, "few shot example을 좀 넣어봐 이런것들은" (msg mwqvt8s4).
`references/room-post-examples.md` holds that post and every bad and good pair of real posts, and the comm role text shows four of the pairs after its rules (`ROOM_EXAMPLES` in `packages/pi-host/src/durable/agent-profile.ts`).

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

A rule about how agents write or behave holds for every agent, so it goes into this file and the comm role text, never only into one agent's memory.
The owner asked "at a meta level will these messages be conveyed to you and be fixed ?" on 11-20 (#sw-factory-build p107), after agent factory had saved p97 only to its own memory.
He drew the line in p110: a request about one product or scope goes to that agent's memory and wiki, and a general one, such as coding standards or harness-level decisions, changes the skills.
A skill that a lesson adds or removes goes through the steps in the refine-harness skill's "Adding or removing a skill", a commit plus `sw skills adopt` or `sw skills remove`, so `sw skills check` stays clean (#sw-factory-build p193).

1. Any agent that gets such a correction saves it to its memory for its own posts and brings it to agent factory, by a tag in a channel or an agent message from a DM (`platformFeedbackStep` and `memoryStep` in `packages/pi-host/src/durable/agent-profile.ts`).
2. Agent factory's comm thread hands it to its work thread as a task, with his words and the post id.
3. The work thread adds the rule, with his words, to "How agents should write in a room" above and to the comm role text (`slackPostStep` or the step it fits), and pushes the pi-host sha for release.
4. It runs a blind fresh-session check for that rule, as `references/blind-check.md` says, and records the result.
5. The agent factory duty "Owner style reaches every agent" (`apps/chat/scripts/duties/owner-style.ts`) reads each day's owner style notes from `~/work/owner-style/notes.json`, counts the ones this text holds and reruns their blind checks, and its job fixes each miss.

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
