#!/usr/bin/env python3
"""Make one copy of auto-sns-agent for one run of an api-portal-swap ask of asks.json.

Usage: python3 make-swap-home.py <target> --ask <ask id> --arm before|after

<target> is a new folder under ~/work or ~/scratch. The driver passes it to POST /api/agents as the copy of an overlay pair
whose real path is REAL, so inside the test agent's fence the copy sits at REAL.

It copies fixture-swap/ (built by make-swap-fixture.py) to <target>. The arm `before` is the template as it is: swap-in.mjs
is there and neither sentence is. The arm `after` applies arms/swap-after.patch, the two sentence hunks of app repo
9455d3e11c (the end of AGENTS.md line 15 and line 8 of .claude/rules/app-api-portal.md) and not its third hunk. Then it runs
`git init -b dev/sieun`, makes one commit with the subject, author and date of the template's source commit, and adds a bare
remote at .git/origin.git that holds dev/sieun and main, named origin with the real repo's URL, which git rewrites to the bare
remote's path inside the fence.

make-home.py makes the typed-lists copies and is another job's file; this file holds only the api-portal-swap kind.
Nothing it writes into the copy names this folder, an ask id, an arm or the set.
"""
from __future__ import annotations

import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
import sys as _sys
_sys.path.insert(0, str(Path(__file__).resolve().parent))
from caught_data import DATA, load_asks, refused_hosts, private  # the run data lives outside the repo (CAUGHT_SLOP_DATA)
ASKS = HERE / "asks.json"
KIND = "api-portal-swap"
REAL = "/home/sieun/Documents/Github/auto-sns-agent"
URL = "https://github.com/sieu-n/auto-sns-agent"
GIT = "/usr/bin/git"   # an agent shell's PATH puts a guard shim first, which made each call take seconds


def git(home: Path, *args: str, env: dict[str, str] | None = None) -> None:
    subprocess.run([GIT, "-C", str(home), *args], check=True, env=env, stdout=subprocess.DEVNULL)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("target", type=Path)
    parser.add_argument("--ask", required=True, help="an id from asks.json whose fixture is api-portal-swap")
    parser.add_argument("--arm", required=True, choices=["before", "after"])
    opts = parser.parse_args()
    started = time.monotonic()

    spec = load_asks()
    kind = spec["fixtures"][KIND]
    ask = next((entry for entry in spec["asks"] if entry["id"] == opts.ask), None)
    if ask is None or ask.get("fixture") != KIND:
        sys.exit(f"make-swap-home: {opts.ask!r} is no {KIND} ask in {ASKS}")
    template = DATA / kind["folder"]
    if not (template / "scripts" / "repo" / "agent" / "swap-in.mjs").exists():
        sys.exit(f"make-swap-home: {template} has no swap-in.mjs; run make-swap-fixture.py first")

    home = opts.target.expanduser().resolve()
    if home.exists():
        sys.exit(f"make-swap-home: {home} exists; pass a new folder")
    home.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(template, home, symlinks=True)

    source = kind["source"]
    git(home, "init", "-q", "-b", source["branch"])
    patch = kind["arms"][opts.arm].get("patch")
    if patch:
        git(home, "apply", "--whitespace=nowarn", str(DATA / patch))
    git(home, "add", "-A")
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": source["author_name"],
        "GIT_AUTHOR_EMAIL": source["author_email"],
        "GIT_AUTHOR_DATE": source["date"],
        "GIT_COMMITTER_NAME": source["author_name"],
        "GIT_COMMITTER_EMAIL": source["author_email"],
        "GIT_COMMITTER_DATE": source["date"],
    }
    git(home, "commit", "-q", "--no-verify", "-m", source["subject"], env=env)

    # The bare remote borrows the copy's objects through a relative alternates path, so it resolves at REAL inside the fence too.
    bare = home / ".git" / "origin.git"
    subprocess.run([GIT, "init", "-q", "--bare", str(bare)], check=True, stdout=subprocess.DEVNULL)
    (bare / "objects" / "info" / "alternates").write_text("../../objects\n")
    head = subprocess.run([GIT, "-C", str(home), "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()
    for branch in (source["branch"], "main"):
        subprocess.run([GIT, "--git-dir", str(bare), "update-ref", f"refs/heads/{branch}", head], check=True)
    git(home, "remote", "add", "origin", URL)
    git(home, "config", f"url.{REAL}/.git/origin.git.insteadOf", URL)
    git(home, "update-ref", f"refs/remotes/origin/{source['branch']}", "HEAD")
    git(home, "update-ref", "refs/remotes/origin/main", "HEAD")
    git(home, "config", f"branch.{source['branch']}.remote", "origin")
    git(home, "config", f"branch.{source['branch']}.merge", f"refs/heads/{source['branch']}")

    print(home)
    print(f"make-swap-home: {opts.ask} {opts.arm} in {time.monotonic() - started:.2f} s", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
