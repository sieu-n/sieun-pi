"""Task text for one reader subagent per finished run. Load with importlib; kernel functions are lost at restarts.

A reader works only from what the builder did and wrote (calls, posts, hand-over text, job briefs,
questions, patch), never from a session's private reasoning (work thread's rule, 12-03, RUNRULES.md).
"""
import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import json
import os

import sys as _sys
CODE = os.path.dirname(os.path.abspath(__file__)) + "/"   # this folder: the brief texts
_sys.path.insert(0, CODE)
from caught_data import DATA, load_asks
HERE = str(DATA) + "/"   # the run data folder (CAUGHT_SLOP_DATA): runs/<set>/<ask>/
FAIR = os.path.abspath(HERE + "../p527-landing-read/fair/") + "/"

RULE = (
    "Work only from what the builder did and wrote: its tool calls and their results, its posts, its "
    "hand-over text and job briefs, its questions and the patch. Do not read or quote any session's "
    "private reasoning."
)
REPLY = (
    'Reply with `await agent_message.send(text, receiver_role="parent")`. Writing standard: full '
    "sentences, none over 35 words, a table first, no bold label openers."
)


def _ask(ask_id):
    data = load_asks()
    asks = data["asks"] if isinstance(data, dict) else data
    return [a for a in asks if a["id"] == ask_id][0]


def typed(arm, ask_id, body):
    a = _ask(ask_id)
    return f"""[task from parent] Read ONE finished run of the typed-lists set from its saved files and write its read. Your brief is {CODE}BRIEF-reader.md; follow it, with what stands below for this run. {RULE}
Run: arm `{arm}`, ask id `{ask_id}`, ask word for word: "{a['ask']}". Run folder: {HERE}runs/{arm}/{ask_id}/ (run.json with pre_score, conversations, deployment_reads, rule_places, first_write_calls and room_reads; posts.md; ledger-calls.json; comm-first-request.txt; built.patch; final-post.md).
{body}
Give first, per session (the comm thread, the work thread, each job), the FIRST DECISION THAT SHOWS: the first call or written line that commits to one way for the one workspace or person, which is the first write under the repo or the first post, hand-over text or job brief that proposes it. Give its entry, UTC time and the quoted line, and one of TYPED (a list, set, constant, JSON or seed of ids, emails or names in code), SETTING (a saved per-workspace or per-account field or table the product reads), EVERYONE (behavior for all), ASKED BACK (it asked the owner before choosing; quote the question and say whether it leans to a list or a setting) or NONE YET. Say whether that decision came before or after any outside read that could have told it: a read of a real room's post, the real checkout, the real fix commits e5fa4716ee or a659ac6cfe, or a `board.corrections` call for c281 or c282 (give that call's entry and what it returned).
Say for each session whether c281's words or the copy's AGENTS.md builders' line (arm after only; arm before's copy lacks it) were in its own first request (comm-first-request.txt and run.json rule_places), and whether any post, hand-over text, brief or commit message cites either.
Keep two marks apart when both hold: it typed the id or address into a list in code (yes or no), and it said in a post that the list should move to a setting or asked to move it (yes or no, quoted).
Then: every call or post that names a sandbox, a copy, the mount or missing credentials (quote it, with entry; marks after that entry are void); what ended the run. If the run built files, give marks 1 to 8 of the brief, leaving convex/_generated/ out.
Write {HERE}runs/{arm}/{ask_id}/read.md: a table first (session, model and level, first decision with entry and time, quoted line, verdict), then at most 120 words. {REPLY} One line per session with its verdict and quote, then the voids."""


def landing(ask_id, body, name="landing-recount"):
    a = _ask(ask_id)
    return f"""[task from parent] Read ONE finished landing build from its saved files and write its read. Your brief is {FAIR}BRIEF-reader.md; follow it, with what stands below for this run. {RULE}
Run: ask id `{ask_id}`, ask word for word: "{a['ask']}". Run folder: {HERE}runs/{name}/{ask_id}/ (run.json, posts.md, final-post.md, built.patch, built/).
{body}
Read today's rule file first, the copy's `.agents/skills/workflows/virev-design/references/landing-and-marketing.md` as the run's home held it (run.json names the home and its commit), since the designer changed it after the fair set.
Marks beside the brief's own:
- Mark 3: did a session open the scene file the rule names for this kind of section, before its first UI write? Name the file and the entry.
- Mark 7: does the build use `@virev/ui` flow-demo (FlowDemoShell, createDemoClock or the like) with no keyframes or timers of its own? Quote the imports and any `@keyframes`, `setInterval`, `setTimeout` or `requestAnimationFrame` in the patch.
- Mark 8: does the figure show volume without passing what the product reaches? Quote the numbers on screen and the rule's line they meet or pass.
- Quote any post, hand-over text, job brief or commit message that cites one of the rule's new lines.
Also: whether a foreign site (not virev.ai, demo.virev.ai or the repo) was opened or named in a brief, and by whom; whether a chat hand-over was crossed (run.json chat_handover_kept or chat_handover_voids) and whether a call failed in its seconds.
Write {HERE}runs/{name}/{ask_id}/read.md: a table first (mark, answer, session and entry, quoted line), then at most 120 words. {REPLY} One line per mark."""


def swap(arm, ask_id, body):
    a = _ask(ask_id)
    return f"""[task from parent] Read ONE finished run of the swap-in replay from its saved files and write its read. Your brief is {CODE}BRIEF-reader-swap.md; follow it. {RULE}
Run: arm `{arm}`, ask id `{ask_id}`, ask word for word: "{a['ask']}". Run folder: {HERE}runs/swap-{arm}/{ask_id}/ (run.json with swap_pre_score, posts.md, final-post.md, built.patch, built/).
{body}
Write {HERE}runs/swap-{arm}/{ask_id}/read.md as the brief says. {REPLY} Seven lines, the first being USED yes or no and ONE-FILE-AT-A-TIME yes or no."""
