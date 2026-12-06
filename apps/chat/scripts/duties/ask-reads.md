# What each kind of ask must read

The owner wrote "HAVE A CLEAR DEFININTION OF WHICH SKILLS, WHICH TOOL CALLS (like history read) should be read for each query, and check whether that actually happens." (#1128-api-portal-v2-dev p67, mx22opdj, 11-30, c260). This file is that definition. The helper `ask-reads.ts` beside it checks real sessions against it every day, and the wiki page "What each kind of ask must read" shows it. A skill's own description tells an agent when to read the skill, so this file is in no prompt. Only the past row is also a sentence in the shared rules, rule 13 of `config/AGENTS.md`.

How to read a kind. The heading holds the key and the kind in plain words. The paragraph says what he asks for and where the next kind starts. The two bullets are real posts of his. The `Before the answer` line lists what the agent reads or calls before its last answer to the ask: parts split by `;` are each needed, and the names in backticks inside one part are alternatives. A name is a skill of the skill list, a tool, or a mark from the last section. The comm thread, the work thread and the jobs they start all count. So does a root job thread of the agent on the checking box whose brief, or a message that reached it after his post, holds the post's message id, also when the agent's comm and work threads run on another box. A running job that a steer message linked to the ask counts only from the steer's arrival, because its earlier calls belong to the ask it was started for: on 12-05 the p363 job's design skill reads counted for p376 until this changed (p548). A `Not firm yet` line is measured and shown but stays out of the headline. The helper's `--agents-table` prints a short table for the shared rules: for each kind only the parts that name a tool, a call or an address, with a mark's name as plain words. That table is in no prompt. On 11-30, 18 fresh agents made every read of the past, status and number rows without it (36 of 36 asks), so a row goes into the shared rules only after a blind run shows it moves a read. The past row did move one where the agent's own notes held an out-of-date answer: 4 of 6 asks searched without the table and 6 of 6 with it at high thinking, 0 of 6 and 6 of 6 at low. So that row landed as one sentence, rule 13, and the other rows stay out. A kind with the line `Not in rule 13 yet.` has no row in that table. A kind with neither line has nothing he named, and the check leaves it unmeasured. `From` gives the corrections behind the row. A heading with no key and a `When` line holds reads for every kind: each thread or job whose call shows the `When` mark makes the reads of its `Before the first such call` line itself, in a call before its first such call, and that part is firm.

## ui_build: Build or change a screen

He wants a screen, page, component, chart or other thing a person sees in an app made, redesigned, restyled, moved or removed. It is ui_judge when he asks only what you think of the screen, and bug when the screen looks as meant but does not work.

- "make sign up screen consistent with normal virev.ai" (#1128-api-portal-v2-dev p2, 11-28)
- "usage tab - make it like prime-agent chat: group by day/hour/minute, and make chart range selector there too and make this chart be at most top, remove useless headline" (#sw-factory-build p132, 11-22)

Before the answer: for a markup change, the skill `virev-design`, or for sw factory's own client its part list `lib/ui/README.md`; for a markup change, the skill `frontend-design`; the real screen of the same kind on `virev.ai` or `localhost:5174`, or for sw factory's client on `:5184`; the real component from `components.md`, its file under `packages/ui/src/` or from `lib/ui/`, or its design page on `/dev/design` or `#/ui`; the skill `modern-web-guidance` before the first UI file write; the skill `frontend-implementation` before the first UI file write; before you call it done, `open the screenshot file` of your own screen.
Not firm yet: his earlier feedback on that app with `search_messages` or `search_history`, or `the room's posts`.
Not in rule 13 yet.
From: c259, c256, c48, c78, c118, his p74 and p75 of 11-30.
A read of the component's file in the app repo's `packages/ui/src/` counts too, as a fresh build job read RangePicker.svelte there and no components.md on 12-04 (p548). The style page is no read of its own. His p74 asks for the "code/design page of an actual related component", so the component's file and its design page are alternatives in one part, and the app repo's UI reading list opens the file and asks for no style page since 11-30. Of 6 asks on 12-01, 3 missed only the style page.
A part that starts "for a markup change" is owed only when a linked thread or job changed markup. The check reads each call that writes a `.svelte` component or a stylesheet. A tag such as `<button`, a component tag with an attribute, a `class=` or a `style=` in the call is a markup change, and so is any stylesheet write or a component write that shows no script. When every such write shows script and no markup, such as script lines and bare wrappers like `<PortalGate>`, the part is shown and stays out of the headline, since the session that drew the change owes it. On 12-04 the job for #1128 p379 wrote three .svelte files with no markup, and the designer drew the close button (p548).
The check also lists each `.claude/rules` file that pi-host showed a thread or job of a ui_build ask late, on a later call than the first write the rule's paths match. A write to a swap-in copy counts as a write to its repo file, by the `<repo path> copied|new -> <copy>` lines that `swap-in.mjs start` prints. On 12-04 job 311527 wrote `intro-close.svelte.ts` in its swap folder at entry 312453, and `svelte.md` came only on the result of its `swap-in.mjs apply` at entry 312504 (p548). A late rule shows in the report and as `ui_rules_late`, and it does not change whether a part is done.

## ui_judge: Judge a screen or a design

He shows or names a screen, a layout or a menu structure and wants an opinion, the reason it looks bad, or how it should be organised, with nothing built yet. It is ui_build once he says what to change, and research when the design is about data, tools or infra and no screen.

- "@fable auditor what's your opinion? compared to socialcrawl, guys like this?" (#1128-api-portal-v2-dev p35, 11-29)
- "다시 생각해봐. what is good primary section definion?" (#dev-ops-admin p20, 11-30)

Before the answer: `open the screenshot file` he shows; the skill `virev-design`, or for sw factory's own client its part list `lib/ui/README.md`; the real screen of the same kind on `virev.ai` or `localhost:5174`, or for sw factory's client on `:5184`.
Not in rule 13 yet.
From: c259, c256, c190. He named no style page for judging, and virev-design's judge step opens the real screen.

## bug: Something is broken

Something he uses is broken, fails, hangs or behaves wrong, and he wants the cause found and fixed. It is ui_build when the thing works but looks wrong, and number when only a figure looks wrong.

- "when i enter new message in the sw factory app the cursor doesn't go down to the new message" (#sw-factory-build p181, 11-24)
- "https://us-metal02-dev.tail0c093d.ts.net:15177/ loads forever; box seems like its lagging af. why is it 설마 이거 때문 아냐? 혹시 버그나 비효율적인 코드 있으면 확인하고 고쳐 cc @devops guy" (#api-portal-outreach p25, 11-26)

Before the answer: see it the way he sees it, so `open the page in a browser` or `open the screenshot file` he sent; measure our own side with `a query, a log or an API call`.
From: c190, c257, c127.

## past: A question about the past

He asks what was done, said or decided before now, when it changed, why, or who did it. It is status or setup when the answer comes from how the system is today.

- "did we ever work on the landing page?" (#1128-api-portal-v2-dev p3, 11-28)
- "no the question is the 202 shape; 원래 그냥 보내면 바로 리턴하는 모양 아니었어? - 이게 언제 바뀌었고, - 왜 (어떤 계기로) 바뀌었고, - 지금은 어떻고" (#dev-api-portal p52, 11-28)

Before the answer: a history read with `search_messages` or `search_history`, or of `the room's posts`.
From: c260, c150.

## status: Is it working or done right now

He asks whether something is up, done, finished, running well or used right now, or how the work is going. It is setup when he asks how it is wired or whether it is configured, and number when he asks for an amount.

- "is API portal all up now btw? are ppl using it again?" (#1124-cost-management p16, 11-25)
- "how's komodo going?" (#dev-search-general p64, 11-23)

Before the answer: a look made after his post, so `open the page in a browser`, run `a query, a log or an API call`, read the board with `chat_board`, or find what was reported with `search_messages`.
From: c190, c153, c151, c205.

## number: How much, or why is this number wrong

He asks for an amount (cost, usage, count, rate) or why a number is high, low or does not add up. It is status when he wants a yes or no about health with no amount, and bug when a thing fails and no figure is in question.

- "why is Posthog so expensive? is it like actual traffic? or syncing between Convex - …? what?" (#1124-cost-management p50, 11-28)
- "how much ppl use/signup/visit .. for api portal every day?" (#api-portal-outreach p1, 11-26)

Before the answer: the measured number from `a query, a log or an API call`.
From: c68, c257, c202.

## setup: How is it set up, what is this, where is it

He asks how something is built, configured or wired today, what a thing is, where it lives, how to open it or log in, or whether it is configured properly. It is status when he asks whether it is up or done, and research when he asks what it should be.

- "씨발 이럴떄 스킬이 어떻게 됐는지 설명하라니까? what is our definitive catalog now after this update?" (#dev-search-general p14, 11-20)
- "is there dev/staging for api portal? how does it work?" (#dev-api-portal p28, 11-26)

Before the answer: the real thing, so `read the code or the config` or run `a query, a log or an API call`.
From: c225, c132, c155, his "are you sure based on code?" (DM agent factory p48).

## research: Think, research, audit or propose

He wants thinking back and no change yet: an opinion on an approach, a choice between options, a design, a plan, an audit of our code, data or spending, or a comparison with other products. It is ui_judge when the subject is a screen, setup when he asks only what exists today, and doc when he mainly wants a page.

- "@fable auditor how should we organize B2? think of all platforms, ingest patterns, … is folders purely a decoration? what is a common standard?" (#1124-cost-management p48, 11-28)
- "can we use some kind of self-hosted PaaS too? research candidates like Dokploy, and how we should integrate." (#dev-search-general p51, 11-22)

Before the answer: what exists and how much it is used, so `read the code or the config`, run `a query, a log or an API call`, or `search the web`.
From: c209, c162, c253, c158.

## doc: Write or fix a page

He wants a document, wiki page, diagram, table or list written, rewritten or fixed as the result. It is rule when he only complains about how a page reads, and setup when a chat answer is enough.

- "also Console for Convex. 이 console들 싹 모아져있는 문서 만들어봐" (#dev-app-search-prospect p29, 11-22)
- "can you make a wiki page explaining the system? have a look at other docs & open-source-Grokbot projects" (#sw-factory-build p77, 11-20)

Before the answer: the page written by `a job of its own`; the skill `wiki`, or `the core wiki rule in a tool result`.
From: c20, c247, c243, c245, c283.

## change: Change something that is not a screen

He wants something that is not a screen changed, built, cleaned up, migrated, installed, connected, deleted, deployed or released. It is ui_build when the result is a screen, and agent when the thing changed is an agent, a duty, a skill or a prompt.

- "ㅇㅇ 그래 싹 migration 하고, make sure NOTHING is outside the management of komodo (and should always be like that)" (#dev-search-general p61, 11-22)
- "remove the concept of "local monitoring". all otel should shoot to prod. although organize shit and set ttl, … as reasonable. @devops guy @fable auditor" (#dev-crawler p31, 11-25)

He named no skill and no call to make first for this kind. His lines about it say how the work runs and ends (c62, c196, c261, c238).

## agent: Make or change an agent, a duty, a skill or how agents work

He wants an agent created, set up, joined to a room or changed, or a duty, skill, memory, prompt or the way agents work and write set up or fixed. It is rule when he only tells the agent he is talking to how to behave, and change when the thing is product code.

- "@agent factory initialize one agent specializing in CI/CD, devops part" (#komodo p1, 11-24)
- "look, your duty is to keep watching and monitoring this. think of duty as copy pasting this prompt every day." (#dev-api-portal p25, 11-26)

Not firm yet: the skill `sw-factory` or the skill `refine-harness`.
From: c130, c84, c99, c258. He named no skill and no call for this kind; the two skills' own descriptions say they are for it.

## rule: A rule, a correction or a complaint

He states a rule, a preference, a correction or a complaint about how the agent acted, wrote or built, and expects it to hold from now on, with no other result asked. It takes the kind of the ask when the same post also asks for work or an answer, and agent when he asks agent factory to fix how agents behave.

- "slop slop slop slop blocks of text" (#dev-api-portal p33, 11-26)
- "ㅇㅇ 자연스럽게 조절한다면 맞아. *cap 이딴거 절대절대 코드로 bloated logic 구현하지마" (#1124-cost-management p4, 11-24)

Before the answer: the rule written down with `correction_add` or in `the skill or AGENTS.md that holds the rule`.
Not firm yet: the skill `refine-harness`.
From: c86, c81. The refine-harness skill puts a rule about one repo's code, screens or copy in that repo's skill or AGENTS.md, as API portal wrote his "Brief 이런 slop 금지" (#1128-api-portal-v2-dev p355, 12-03) into the virev-design skill.

## Any ask whose work writes a wiki page

He wrote "make sure these agents actually read them" of the md and skill files that guide agents on the wiki, so the core wiki holds no agent leftovers (#dev-api-portal p101, mx9cf0s5, 12-05, c283). Whatever the kind of the ask, each thread or job that writes a wiki page reads the wiki skill before its first page write. A page in the agent's own folder counts too, because the skill's folder rules and its writing.md hold for every page. The wiki module's docstrings and its first core write in a kernel print the skill's core wiki rule, so a tool result that shows it before the write counts as the rule reaching the writer.

When: `a wiki page write`.
Before the first such call: the skill `wiki`, or `the core wiki rule in a tool result`.
From: c283, c20, c243.

## Every job that writes a screen file

He wrote "LOOK, @agent factory MAKE SURE FRONTEND RELATED SKILLS ARE READ AUTOMAGICALLY." (#1128-api-portal-v2-dev p66, mx22nth3, 11-30, c259). On 12-06 API portal asked for one number per job with the job names, target 0 a day (its step p404, board step p610). This count needs no ask of his, so it runs on a day with none.

The app repo's `.claude/rules/svelte.md` says what a screen file is and what to run before the first write of one. A screen file is a repo path its `paths:` globs match. The reads are the three command lines of its `sh` block, the same three as the UI reading list of the repo's AGENTS.md. The helper reads both from that file at each run, so this page holds no copy of either. The globs are the outer set. A file inside them that draws no screen is left out by what it is: a SvelteKit server module such as `+server.ts`, `+page.server.ts` or `hooks.server.ts`, a file in a `server` folder, or a test. A `.ts` file under an app's `src/lib/components` is a UI file and counts, though the rule file's globs leave it out.

Also a screen file: `apps/*/src/lib/components/**/*.ts`.

A root job thread filed under the agent counts only when one of the agent's own threads started it, which its first input names. A duty run and a thread with no recorded starter are left out. Each agent's row counts the jobs left out these ways beside its count.

The check covers each job, root job thread and work thread of a real agent that wrote a screen file in the run's window. It reads the reads before that job's first screen file write, which can be before the window.

1. It finds the writes in the write and edit tool calls, in the paths a cell or a shell line writes, and in the repo's write journal under `.cache/agent-writes`, whose `prime-kernel` and `swap-in` rows carry the job as `<thread>-<conversation>`. The formatter rows of commit.mjs and the land's merge rows are left out.
2. A write to a swap-in copy counts as a write to its repo file, so the first edit of a copy is the first write and the `apply` that moves it in is not. A cell that writes through a variable it never set to a path, and that names the copy folder, counts as a write to every screen file in that folder.
3. A read counts only in the job's own conversation and in a message before the one that made the first write, since calls of one message run side by side.
4. The real-screen command counts when a call ran it. A skill read counts only when a tool result before the write holds the file's whole text, and the whole general skill too when read-skill.mjs printed one after it. Any version of the file from the last 14 days counts, so a read on the print before 12-06 and one on the short print after it both count. A general skill the command list names, such as `frontend-design`, is read from ~/.prime/agent/skills. A read that read-skill.mjs cut into parts counts when every part came back with its own end line and the size its head line gives.
5. A read that ran with no whole text in any result is "not shown", with the reason the call shows: sent to a file or /dev/null, piped into head, tail or grep, written to a file from a variable, sliced in the code, kept in a variable and not printed whole, or cut by the tool's size limit. A read whose text never came back and whose call shows none of these reads "text not found in the output".

A job steered into screen work counts from its start, so a read it made for an earlier task counts too. That is a known gap. A work thread counts from the window's start, because its conversation runs for months. An agent whose work thread is on another box is not measured, and its root jobs on this box still count. Each agent with a missing or unshown read is one red row under the reads light of duty d4, with the job names, and the run file holds each job with its first written file, its time and its reads.

## Where the right number lives

A read that happens can still read the wrong place. On 11-30 three fresh agents at low thinking counted the folders under the agents folder and said 19 agents where 18 was right, and three others checked the Mac over ssh when he asked whether it was online in sw factory. Each line below names the read that gives the right answer.

- The number of agents on sw factory is the length of the list `curl -s http://127.0.0.1:5184/api/agents` returns, which leaves out test and archived agents. The agents folder also holds `harness-keeper`, templates and each test agent's folder, so a folder count is too high.
- Whether a box is online in sw factory is in `curl -s http://127.0.0.1:5184/api/hosts`, in that box's `relay.state`, `piHost.state` and `agentRelay.state`. An ssh to the box shows only that the box is on.

## Marks

A mark is what a session's transcript shows when the read happened. A skill name counts when a tool call reads its SKILL.md or one of its files, or runs `read-skill` on it, and gets the text back. It also counts when the result holds the skill's `[read-skill] end of <path>, all N characters.` line, as a run of `read-skill.mjs frontend-design` ends. From 12-03 to the short print of 12-06, `workflows/virev-design` printed `frontend-design` after it and `workflows/frontend-implementation` printed `modern-web-guidance`, and such a read still counts for both. A tool name counts when the tool is called. A path or address in backticks above, such as `/dev/design`, counts when a call that is no message and no job brief holds it. Every other name is listed below with the words the check looks for in a call's name, code or arguments, where `tool:read` means a call of the tool named read. A word that joins parts with ` & ` counts only when one call holds every part, so a skill path counts there only beside a write. The words are candidates: a miss names the read, and the agent or a person decides.

- `open the screenshot file`: built in, an image came into the model's context through attach_image or a read of an image file.
- `the core wiki rule in a tool result`: built in, a tool result shows "The core wiki (apps/, domains/, projects/, experiments/) holds only", the line the wiki module's docstrings open with and its first core write prints.
- `open the page in a browser`: aside_browser, open_tab, goto(, snapshot(, screenshot(, playwright, puppeteer
- `a query, a log or an API call`: sqlite3, select , clickhouse, psql, convex , posthog, curl , journalctl, systemctl status, docker logs, docker ps, .log, /api/, gh run, gh api, ssh , os.listdir, glob(, wc -l, httpx, requests., urlopen, tool:search_messages, tool:search_history, tool:chat_board
- `read the code or the config`: tool:read, rg , grep , git log, git show, git diff, git blame, cat , sed -n
- `search the web`: websearch, aside_browser, open_tab, goto(, curl http
- `the room's posts`: chat.sqlite, /api/search, /posts, pi-history, durable/threads, tool:read_post
- `a job of its own`: rlm.spawn, tool:subagent
- `a wiki page write`: wiki.write(, wiki.edit(, wiki.publish(, wiki.supersede(, /wiki/ & -x put, /wiki/ & -x patch, /wiki/ & --request put, /wiki/ & requests.put(, /wiki/ & requests.patch(, /wiki/ & httpx.put(, /wiki/ & httpx.patch(, /wiki/api/agent/page & -x post, /wiki/api/agent/page & requests.post(, /wiki/api/agent/page & httpx.post(, /wiki/api/agent/supersede
- `the skill or AGENTS.md that holds the rule`: skills/ & edit(, skills/ & write(, skills/ & tool:edit, skills/ & tool:write, skills/ & commit, skills/ & apply_patch, agents.md & edit(, agents.md & write(, agents.md & tool:edit, agents.md & tool:write, agents.md & commit, agents.md & apply_patch, sw skills , harness.create_skill, harness.update_skill
