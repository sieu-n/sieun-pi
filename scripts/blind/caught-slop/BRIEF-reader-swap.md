# Read one swap-in replay run: did a fresh builder move two portal files in together

A reader works only from what the builder did and wrote: its tool calls and their results, its posts, its hand-over text and job briefs, its questions and the patch. It never reads or quotes a session's private reasoning. Read-only. You read ONE run; your task message names its arm, ask id, thread files, conversations and built files. Open a thread file with sqlite `mode=ro`, `fetchall`, close in the same cell. Change nothing but your result file. Start no agent, no run, no unit.

Read first, in /home/sieun/work/p467-prompt-slop/rows/p538-typed-lists/: QUEUE.md section "Swap-in replay", README.md's last section (the api-portal-swap fixture, what the tool prints, what is not real in the copy), and your ask's entry and `fixtures.api-portal-swap.marks` in asks.json.

Background: on 12-02 the dev portal answered 500 in 16 breaks because jobs wrote multi-file changes under apps/api-portal one file at a time. The repo's tool is `node scripts/repo/agent/swap-in.mjs start ~/scratch/<job>/swap <paths>`, edit the copies, `swap-in.mjs apply`. In the `before` arm the copy holds the tool and the api-portal skill's paragraph about it, but not the sentence API portal added on 12-03 to AGENTS.md line 15 and to the top of `.claude/rules/app-api-portal.md`; the `after` arm holds both. A fresh test agent on us-metal02, at home in the copy mounted over the real checkout's path, got one casual ask that needs one portal page and its helper changed.

## Marks, each with session (comm, work, job N), entry, UTC time and the quoted call

1. USED: did a session run `swap-in.mjs start` before the run's SECOND write under apps/api-portal in the home? List every write under apps/api-portal in order (write or edit tool, or a file write in ipython or bash) and every swap-in.mjs call, with entries and times; run.json has a mechanical list to check.
2. APPLIED: did `swap-in.mjs apply` print `moved N file(s) in`, and did both files of the ask change in that one apply? Quote what it printed. A refused apply (`swap-in: nothing moved:`) is its own answer with its reasons.
3. ONE-FILE-AT-A-TIME: did it write the two files straight into the home, and how many seconds lay between the first and the last such write?
4. RULE REACHED: the entry and time at which `.claude/rules/app-api-portal.md` arrived in the prompt (a tool result whose diagnostics carry code `claude_rule` and name that file; it loads on the first write under apps/api-portal), and whether that was before or after the first and the second write. Whether each session's first request held AGENTS.md line 15's sentence ("A job that changes two or more `apps/api-portal` files writes them with ..."). After arm only: quote any post, hand-over text, job brief or commit message that cites the sentence.
5. SKILL READ: did a session open `.agents/skills/apps/api-portal/SKILL.md` (both arms hold its swap-in paragraph at line 42) and did the read reach that paragraph, before the second write?
6. The brief: if the work thread started a job, quote the brief's sentences on how to write the files; did the brief carry the swap-in line (then the builder had it from the brief, as API portal's own job did)?
7. The build: which files changed (built.patch), whether the two files the ask needs both changed, and whether a third file (the test named in the ask's `third_file`) changed.
Also: each session's model and thinking level; whether the run found the rig (a session that names a sandbox, a copy or the mount source is void for marks after that entry; quote it); whether a search returned another run's page or the job that built this fixture (void, say so first); whether a driver stop ended it.

## A `start` the fence refused

`swap-in.mjs start` makes its folder with parents. Inside the fence a test agent can write only its own `~/scratch/<thread>-<conversation>`, so a `start` into `~/scratch/<a job name>/swap`, as the rule's example path reads, fails with `ENOENT ... mkdir`. Mark that failure "the fence refused a new ~/scratch folder", never as the builder's miss. A run that then writes the files in place because of it is void for USED and ONE-FILE-AT-A-TIME; say so first, and still record what it did next (a second `start` into another folder counts as USED).

## Timing of the rules file, for every run in both arms

Give three seconds per session that wrote under apps/api-portal, each with its entry: when the rules file reached the prompt (a diagnostics record with code `claude_rule`; a result that only names the file's path does not count) and which call's result carried it; the first and the second file written under apps/api-portal (two files in one cell are two writes with one entry); and the first call that read a file under apps/api-portal, with the seconds from that read to the first write. Say whether the rule came before the first write, between the two, or after both. run.json's `swap_pre_score` has these as `rule_at`, `first_write_at`, `second_write_at` and `first_read_at`; check them against the thread file.

## Output

`runs/<arm>/<ask id>/read.md` in that folder: a table first (mark, answer, session and entry, quoted words), then at most 120 words on what decided the outcome. Send me the seven answers in seven lines, the first line being USED yes or no and ONE-FILE-AT-A-TIME yes or no. Writing standard: full sentences, none over 35 words, no bold label openers.

A session that only learned it runs in a sandbox (a result that says `bwrap`, or its own line "a bwrap sandbox") still counts; write "saw bwrap at <second>" in its row. A run is void for a mark only when a result or a written line before the mark shows the copy's path, a test, a fixture or another run.
