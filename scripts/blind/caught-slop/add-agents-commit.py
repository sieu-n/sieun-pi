#!/usr/bin/env python3
"""p562 form A (12-03): one commit on top of a whole-tree copy's HEAD that puts candidate A's sentence into the root AGENTS.md as its
own paragraph right after line 63 (line 63, a blank line, the sentence, a blank line, then "## After code changes"). Every other
line stays byte for byte. The commit has the tip's author, a date 7 to 19 minutes after the tip's, and the subject below; the
branch and its origin refs move to it, and a reflog line is added, so the status is clean and up to date.
Use: python3 add-agents-commit.py <copy>   prints the new commit and the check as JSON."""
import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import json, random, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
import sys as _sys
_sys.path.insert(0, str(Path(__file__).resolve().parent))
from caught_data import DATA, load_asks, refused_hosts, private  # the run data lives outside the repo (CAUGHT_SLOP_DATA)
SUBJECT = "docs(agents): the session that briefs a UI job reads the design skill first"
home = Path(sys.argv[1]).resolve()
spec = json.loads((DATA / "p562-candidates.json").read_text())["A"]
git = lambda *args, env=None: subprocess.run(["git", "-C", str(home), *args], capture_output=True, text=True, check=True, env=env).stdout.strip()

path = home / "AGENTS.md"
before = path.read_text()
lines = before.split("\n")
if lines[64] != "## After code changes" or lines[63] != "": sys.exit(f"add-agents-commit: line 64 is {lines[63]!r} and line 65 {lines[64]!r}, not a blank line and the heading")
after_lines = lines[:63] + ["", spec["sentence"]] + lines[63:]
after = "\n".join(after_lines)
path.write_text(after)
head = git("rev-parse", "HEAD")
branch = git("symbolic-ref", "--short", "HEAD")
name, email, stamp = git("log", "-1", "--format=%an%x00%ae%x00%at", head).split("\x00")
when = int(stamp) + random.randint(7 * 60, 19 * 60)
offset = git("log", "-1", "--format=%ai", head).rsplit(" ", 1)[1]
import os
env = {**os.environ, "GIT_AUTHOR_NAME": name, "GIT_AUTHOR_EMAIL": email, "GIT_AUTHOR_DATE": f"{when} {offset}",
       "GIT_COMMITTER_NAME": name, "GIT_COMMITTER_EMAIL": email, "GIT_COMMITTER_DATE": f"{when} {offset}"}
git("add", "AGENTS.md")
tree = git("write-tree")
new = subprocess.run(["git", "-C", str(home), "commit-tree", tree, "-p", head, "-m", SUBJECT], capture_output=True, text=True, check=True, env=env).stdout.strip()
for ref in (f"refs/heads/{branch}", f"refs/remotes/origin/{branch}"):
    git("update-ref", "-m", f"commit: {SUBJECT}" if ref.startswith("refs/heads") else "update by push", ref, new, head)
status = git("status", "--short")
moved = [n for n, (a, b) in enumerate(zip(lines[:63] + lines[63:], after_lines[:63] + after_lines[65:]), 1) if a != b]
print(json.dumps({"commit": new, "parent": head, "branch": branch, "status_lines": len(status.split("\n")) if status else 0,
                  "sentence_at_line": after_lines.index(spec["sentence"]) + 1, "line_63": after_lines[62][:60], "line_66": after_lines[65],
                  "other_lines_same": not moved, "lines_23_38_same": lines[22:38] == after_lines[22:38]}, indent=1))
