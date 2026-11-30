# The blind fresh-session check

This section of the sw-factory skill moved here whole. It has the 7 steps of a change to how agents write, each blind script with its `--set` and what the set checks, how to read a fail, and the rules for a test agent and a walk on live :5184. A rule number in it, such as rule 5, is a rule of `references/writing-in-rooms.md`.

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
