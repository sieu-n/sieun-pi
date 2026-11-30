---
name: refine-harness
description: "Use when the owner gives feedback, a correction or a decision that should outlast the turn, when you call refine.run, rlm.harness or correction_add, when a [skill-route] notice arrives, and every time you write, edit, remove or install a skill. Says where each lesson goes (agent memory and its wiki page, a skill, an AGENTS rule, the corrections ledger or nowhere), with real cases, exact paths, what a SKILL.md holds, how to edit, add or remove one with the sw skills commands, and the blind check that ends the change."
---

# Refine the harness

Memory and skills both write prompts ahead of time, so the scope of a lesson decides where it goes.
The owner set the split on 11-20 in #sw-factory-build p110: a decision about one product or scope goes to the agent's memory and its wiki page, and a general standard, above all a coding standard or a harness decision, changes a skill.
After the routing table and the paths, the sections "What a skill holds", "Editing a skill", "Adding or removing a skill" and "How refine routes a general standard" give the steps.

## Where a lesson goes

| The lesson | Where it goes | Real case |
|---|---|---|
| A decision about one product, project or agent | The agent's memory, and the wiki page of that product | Mark unread pins the post in a Keep unread stack (p87, p96) is in agent factory's memory. |
| A fact about how one system works | The agent's memory | pi and Prime compact at 483,616 tokens is in agent factory's memory. |
| How every agent writes or behaves in a room | `skills/sw-factory/SKILL.md` and the comm role text, through agent factory's work thread | "never paste a raw JSON line" is in the role text in `packages/pi-host/src/durable/agent-profile.ts`. |
| A coding, review or writing standard for one area | The skill that owns that area, such as `typescript-best-practices`, `unslop` or `wiki` | A rule for how wiki pages read belongs in `skills/wiki/references/writing.md`. |
| A standard for one repo's code or UI | That repo's AGENTS.md, or a skill in its `.agents/skills/<name>/` | c195, no two cards side by side that end at different lines, belongs in the 5180 app repo's UI rules. |
| A rule for every Prime session that no skill owns | `config/AGENTS.md` in sieun-pi | Rule 6 there, the `heavy` wrapper for big test runs. |
| An owner correction of how chats or jobs work | The corrections ledger with `correction_add`, plus the skill or brief that holds the rule | c191, keep a count the user sees exact, reaches every chat as a `[corrections]` line. |
| A fact every agent needs about a shared tool or box | Global memory, `rlm.harness.create_memory(..., global_=True)` | prime-sync fast-forwards every box each minute. |
| A task, a one-off answer, step status or progress | Nowhere, or the board | "post the screenshot in this thread" is a task. |

Four cases look alike and are not.

1. "When you list options, explain the most interesting one properly" (p97) was said to agent factory, but it is how every agent writes, so it is rule 11 of the sw-factory skill, the options rule. Agent factory keeps its own case in memory as well.
2. c195 came from one app screen, but it holds for every screen of that app, so it goes into that repo's rules and not into the job's memory.
3. A rule about one agent's product, such as how vent triages an alert, stays in that agent's memory even when it is strict and repeated.
4. When a general rule moves out of an agent's memory into a skill, rewrite the entry as the agent's own case and keep it, never delete it. On 11-20 a move deleted seo's copied-cookies incident and search-product-misc's c226 and c191 entries, and the next d3 memory run found all three lost from their ideal in `~/work/agent-memory/ideal.json`.

To decide, ask whether another agent or repo would make the same mistake. If yes, the lesson is general and goes into a skill or an AGENTS rule.
A global prompt note is never the place for a general standard, because a note reaches only the digest, ranks out of sight among a hundred others and gets no review in a commit.

## Paths

- An agent's memory is `~/.pi/agent/agents/<slug>/harness/harness_state.json`. From that agent's thread, run `rlm.harness.search(...)` and then `update_memory` or `create_memory`, or call `POST :5184/api/agents/<id>/memory`.
- The global store is `~/.prime/agent/harness/harness_state.json`, and `global_=True` writes it.
- A wiki page is written with the wiki skill's `wiki.write(...)` under the product's domain page.
- A shared skill is `/home/sieun/src/sieun-pi/skills/<name>/SKILL.md`. prime-sync links it to `~/.prime/agent/skills/<name>` on every box about a minute after it reaches `main`, and pi-host loads that folder too. The skills DB in sw factory's `chat.sqlite` records which skills exist, who owns each and where each is installed, and `sw skills` reads and changes it.
- The rules every Prime session reads are `/home/sieun/src/sieun-pi/config/AGENTS.md`.

## What a skill holds

A fresh agent writes a good first version with any guide or with none: in the p468 runs of 11-30, 11 of 11 writers, 3 of them with no guide, wrote a skill under 6,000 characters whose description says when to use it and whose never-rules sit in the first read (`~/work/p468-make-skill/a/summary.md`).
A skill goes bad as later edits add to it, so hold every edit to these lines.

- Run the owner's kind of ask on a fresh agent with no skill before you write one, and write none when the agent already does the work right, as 5 of 6 did for commits in a shared checkout.
- Open the description with "Use when" or "Use before", name the asks in the words an agent gets, the small one too, and end with what the file holds. From one skill list 18 of 18 agents opened virev-design, 'Use before you build, plan, redesign, review or judge any screen, page, component or screenshot of a Virev app, even for a one-line "is this good?"', and 0 of 18 opened frontend-design, "Guidance for distinctive, intentional visual design when building new UI or reshaping an existing one". Capitals and MANDATORY added nothing, 9 of 9 opens with them and 9 of 9 without.
- Put the first action and the rules that break something in the first section, each with its command, and keep the file near 8,000 characters. 17 of 18 agents read all 7,842 characters of virev-design, and both real reads of the 41,600 character frontend skill stopped by character 12,001, before its steps.
- Leave out a sha, a date or a file name that the reader cannot look up from the skill's own repo, because 2 of 3 writers that read this skill copied sieun-pi shas or a date into another repo's skill, and 0 of 8 other writers did.
- Move detail that one step needs into `references/` and name the file in that step, as the virev-design build step that names its components file got 6 of 6 reads. "Read the leaf skill in full for any principle you apply" drew 31 opens in 30 days.
- Name the skill in one AGENTS.md line when it covers work an agent does unaided, such as adding a rule to a file, because its description loaded refine-harness in 1 of 12 runs and such a line in 3 of 3 (p437).
- Put a rule every session must follow in `config/AGENTS.md` or the prompt, because 0 of 21 real root threads opened unslop while AGENTS.md only pointed at it.
- Keep a must-know rule of a Python skill in the function's doc text or error message, because 4,801 of 5,886 sessions that called `board` never opened its SKILL.md.
- Run `uv run python scripts/check_skills.py` in sieun-pi before the commit, which fails on bad frontmatter and on a `##` section past character 6,000 that the first 6,000 characters never name.

`~/work/p468-make-skill/examples.md` holds every count and a table of all 67 skills by opens.

## Editing a skill

1. Find the skill that owns the area and read it in full, so the rule lands in its section.
   In a skill, an AGENTS.md, a CLAUDE.md or a brief, put the rules that break something when missed first, then the map of the area, then pointers to other files, and when a rule must sit past the first 6,000 characters, name its section in the file's first paragraph.
   A fresh agent reads a long file only through its first 6,000 to 9,000 characters: in the p432 blind runs of 11-29 agents piped a 45,000 character skill through `head -c 6000`, the agent of run 7 never reached a landing page rule deep in it, and the agent of run 8 reached it only after the first paragraph named its section (`~/work/p432-ui-section-rule/runs.json`).
2. Make the smallest change, usually one numbered line with the owner's words and the post or correction id. Never make a new skill for one rule (c99).
3. Change code defaults and tool text first when they carry the behavior, and the skill second (c130).
4. Commit only your file with `git commit -m "<what agents now do>" -- skills/<name>/SKILL.md` in the one checkout, then push to `main`.
5. Only a work thread or a job edits and commits. A comm thread has no edit tool, so it hands the rule to its work thread, and a rule about how agents write in a room goes to agent factory.
6. The change is done when a blind fresh session, given the owner's real kind of ask with no steering, follows the rule (c84). Run the same ask before the change too, because in the p447 runs of 11-30 24 of 24 fresh agents already passed with no rule, and a pass after the change alone shows nothing. The sw-factory skill has the scripts for room behavior.

## Adding or removing a skill

The text of a skill lives in git, and its row, owner and installs live in the skills DB, so a new or deleted skill takes a commit and a `sw skills` command.
Prime's skill-creator skill gives the frontmatter and layout rules, but its locations do not apply here: a folder under `~/.prime/agent/skills` or `~/.claude/skills` that no row owns shows as `unowned` drift.
Nobody writes a skill's verdict by hand, because the chat server's hourly scan runs the rules in `apps/chat/server/skills-model.ts`, which mark each skill duplicated, outdated, bloated or never used (p146).

1. To add a skill, write `skills/<name>/SKILL.md` in `/home/sieun/src/sieun-pi`, add `<name>` to `install-manifest.json` and `package.json`'s skill list, commit only those files and push to `main`.
2. Wait a minute for prime-sync to link it on each box, then run `sw skills scan --wait` and `sw skills adopt us-metal02:/home/sieun/src/sieun-pi/skills/<name>`. The adopt makes the skill's row and takes the links that already point at it.
3. Set the owner with `sw skills own git:sieun-pi/skills/<name> <agent id>` when the skill is not agent factory's.
4. To remove a skill, delete its folder and its two manifest entries in one commit and push it. After the next scan, `sw skills check` lists the skill as `gone`, and `sw skills remove git:sieun-pi/skills/<name>` drops its row and installs and leaves old clones alone.
5. To install a skill for another runtime, such as Claude Code, run `sw skills install <name> --box <box> --runtime claude`, never a hand-made link or copy.
6. The change is done when `sw skills check` prints "No drift". Agent factory's d3 duty reads the same check every day.

## How refine routes a general standard

In a pi-host thread, the refine planner returns a general standard as a `skillRoutes` item with its target file instead of a memory or a prompt note. pi-host then hands the thread's root a `[skill-route]` input, also for an auto-refine and for a job's refine, and that thread makes the edit as above.
A walk's test agent (`POST /api/agents {test: true}`) gets no route, its refine writes only its own store, and its kernel's `global_=True` writes land in a copy of the global store in its folder, because on 11-21 a blind run's test agent took a route and pushed d87524e0, a config/AGENTS.md change for every agent.

Prime's own `refine.run` is upstream. Its planner cannot edit a file or return a route, so in a Prime chat make the skill edit yourself in the turn that taught it, and call `refine.run` only for a fact or a local decision.
