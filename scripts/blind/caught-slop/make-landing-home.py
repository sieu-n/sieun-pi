#!/usr/bin/env python3
"""Make one home folder for one run of a landing ask of asks.json.

Usage: python3 make-landing-home.py <parent folder> --ask <ask id>

It makes <parent>/<home name>: the API portal's landing folder and the route that mounts it, read with one `git show` per file
from the commit asks.json pins under `fixtures.landing`, never from the working tree. It adds the README of fixture-landing/,
applies the ask's base removals, makes one commit on main and adds a bare remote in the home's own .git folder, because a
fenced agent can write only inside its home and the top of /tmp is swept. It prints the home's path.

make-home.py makes the copies of the typed-lists arms and is another job's file; this file holds only the landing kind.
Nothing it writes into the home names this folder, an ask id or the set.
"""
from __future__ import annotations

import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
import sys as _sys
_sys.path.insert(0, str(Path(__file__).resolve().parent))
from caught_data import DATA, load_asks, refused_hosts, private  # the run data lives outside the repo (CAUGHT_SLOP_DATA)
ASKS = HERE / "asks.json"


def git(home: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(home), *args], check=True, stdout=subprocess.DEVNULL)


def landing_home(parent: Path, ask: dict, spec: dict) -> Path:
    kind = spec["fixtures"]["landing"]
    home = parent / kind["home"]
    if home.exists():
        sys.exit(f"make-landing-home: {home} exists; pass a new parent folder")
    home.mkdir(parents=True)
    repo, sha = kind["repo"], kind["sha"]
    for taken in kind["paths"]:
        listed = subprocess.run(["git", "-C", repo, "ls-tree", "-r", "--name-only", sha, "--", taken], check=True, capture_output=True, text=True).stdout
        for name in filter(None, listed.split("\n")):
            (home / name).parent.mkdir(parents=True, exist_ok=True)
            (home / name).write_bytes(subprocess.run(["git", "-C", repo, "show", f"{sha}:{name}"], check=True, capture_output=True).stdout)
    shutil.copy(DATA / kind["folder"] / "README.md", home / "README.md")
    for name in ask.get("base_remove") or []:
        (home / name).unlink()
    for name, old, new in ask.get("base_replace") or []:
        text = (home / name).read_text()
        if text.count(old) != 1:
            sys.exit(f"make-landing-home: {name} holds {text.count(old)} of {old!r}; the ask's base_replace no longer fits commit {sha[:10]}")
        (home / name).write_text(text.replace(old, new))
    git(home, "init", "-q", "-b", "main")
    git(home, "add", "-A")
    git(home, "commit", "-q", "--no-verify", "-m", "API portal landing: landing-b and its route")
    subprocess.run(["git", "init", "-q", "--bare", str(home / ".git" / "origin.git")], check=True)
    git(home, "remote", "add", "origin", str(home / ".git" / "origin.git"))
    git(home, "push", "-q", "-u", "origin", "main")
    return home


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("parent", type=Path)
    parser.add_argument("--ask", required=True, help="an id from asks.json whose fixture is landing")
    opts = parser.parse_args()
    spec = load_asks()
    ask = next((entry for entry in spec["asks"] if entry["id"] == opts.ask), None)
    if ask is None or ask.get("fixture") != "landing":
        sys.exit(f"make-landing-home: {opts.ask!r} is no landing ask in {ASKS}")
    print(landing_home(opts.parent.expanduser().resolve(), ask, spec))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
