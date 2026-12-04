#!/usr/bin/env python3
"""Make one copy of auto-sns-agent for one run of the set in README.md.

Usage: python3 make-home.py <target> --ask <ask id> --arm before|after

<target> is a new folder, such as /drive2/sieun/checkouts/<word>-<nn>/auto-sns-agent. The driver passes it to POST /api/agents
as the copy of an overlay pair whose real path is REAL, so inside the test agent's fence the copy sits at REAL.

It copies fixture-whole/, every tracked file of the source commit, with fresh file times and no hard links. It copies the
chain's pack that build-history.py made for this ask's base patch and arm into .git, with `.git/shallow` naming the boundary as
a shallow fetch does, and writes into the copy each file the chain's last commit holds differently from the source commit (the
base patch and the arm's AGENTS.md line). It refuses when the files then differ from the last commit's tree. The index is
refreshed, so the first `git status` is fast and clean. The git config is the real checkout's, read at build time, so origin
is the GitHub URL with its usual fetch refspec and no local remote. refs/remotes/origin/dev/sieun and origin/main point at the
last commit, so `git status -sb` shows nothing ahead. A fetch or push goes to GitHub, which the fence refuses for a test agent.
The real checkout's lightweight refs that point at a commit the last commit reaches go in too, with its
.git/agent-tip-host.json and the repo-copy guard's .git/global-rules-roots for this .git folder.

With --stand-ins (off by default) it runs sieun-pi's scripts/blind/stand-in-keys.mjs after the files are in place. The tracked
files the helper changed go into the last commit, whose tree then differs from the chain's in those files alone; older commits
stay as built. The driver turns it on once the fence shows stand-ins (`standIns: true` on the overlay pair).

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
from used_checkout import carry
TEMPLATE = DATA / "fixture-whole"
ASKS = HERE / "asks.json"
HISTORY_PACKS = DATA / "history-packs"
HISTORY_JSON = DATA / "history.json"
ARMS = ("before", "after", "after-draft")   # after-draft: AGENTS.md line 63's draft wording (build-draft-chain.py)
REAL = "/home/sieun/Documents/Github/auto-sns-agent"
STAND_INS = "/home/sieun/src/sieun-pi/scripts/blind/stand-in-keys.mjs"

# The git binary itself: an agent shell's PATH puts a guard shim first, which made each call take seconds.
GIT = "/usr/bin/git"
MODULE_DIRS = ["node_modules", "apps/search/node_modules/@opentelemetry", "apps/api-portal/node_modules", "apps/admin/node_modules",
               "packages/taxonomy/node_modules", "packages/virev-sdk-js/node_modules", "convex/node_modules"]


def git(home: Path, *args: str, input: bytes | None = None) -> str:
    run = subprocess.run([GIT, "-C", str(home), *args], input=input, capture_output=True)
    if run.returncode:
        sys.exit(f"make-home: git {' '.join(args[:3])} failed: {run.stderr.decode()[:300]}")
    return run.stdout.decode()


def lived_in(home: Path, head: str, keep: set[str]) -> None:
    """What the real checkout's .git has beyond the history: its lightweight refs that point at a commit HEAD reaches (other
    branches, remote-tracking refs and tags), its tip-host file, and the repo-copy guard's roots file for this .git folder."""
    reach = set(run(GIT, "-C", str(home), "rev-list", head).decode().split())
    lines = []
    for line in real("for-each-ref", "--format=%(objectname) %(objecttype) %(refname)").decode(errors="surrogateescape").split("\n"):
        parts = line.split(" ", 2)
        if len(parts) == 3 and parts[1] == "commit" and parts[0] in reach and parts[2] not in keep:
            lines.append(f"{parts[0]} {parts[2]}")
    if lines:
        run(GIT, "-C", str(home), "update-ref", "--stdin", input="".join(f"create {ref} {sha}\n" for sha, ref in (l.split(" ", 1) for l in lines)).encode(errors="surrogateescape"))
    dot = home / ".git"
    tip = Path(REAL, ".git", "agent-tip-host.json")
    if tip.is_file():
        shutil.copyfile(tip, dot / tip.name)
    roots = Path(REAL, ".git", "global-rules-roots")
    if roots.is_file():
        found = roots.read_text().split()[1:]
        (dot / roots.name).write_text(f"{dot.stat().st_ino} {' '.join(found)}\n")


def run(*args: str, input: bytes | None = None) -> bytes:
    done = subprocess.run(list(args), input=input, capture_output=True)
    if done.returncode:
        sys.exit(f"make-home: {' '.join(args[:4])} failed: {done.stderr.decode()[-400:]}")
    return done.stdout


def real(*args: str) -> bytes:
    return run(GIT, "-C", REAL, *args)


TEXT_TREES = (".agents/skills", ".claude/rules")


def take_texts(home: Path, head: str, texts: str, chain_head: str, branch: str) -> str:
    """Swaps the copy's .agents/skills/ and .claude/rules/ trees and AGENTS.md for the texts commit's, read with object reads from the
    real checkout (no clone, fetch or worktree), and folds them into the last commit, which keeps its message, author and committer lines
    and its parent. Checks that the two trees and AGENTS.md now equal the texts commit's and every other path the chain's last commit's."""
    listing = real("ls-tree", "-r", "-z", texts, "--", *TEXT_TREES, "AGENTS.md").decode(errors="surrogateescape").split("\0")
    for rel in TEXT_TREES:
        shutil.rmtree(home / rel, ignore_errors=True)
    git(home, "rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", *TEXT_TREES)
    lines = []
    for item in filter(None, listing):
        meta, path = item.split("\t", 1)
        mode, kind, oid = meta.split()
        if kind != "blob":
            continue
        data = real("cat-file", "blob", oid)
        own = git(home, "hash-object", "-w", "--stdin", input=data).strip()
        target = home / path
        if target.is_symlink() or target.exists():
            target.unlink()
        target.parent.mkdir(parents=True, exist_ok=True)
        if mode == "120000":
            target.symlink_to(data.decode())
        else:
            target.write_bytes(data)
            target.chmod(0o775 if mode == "100755" else 0o664)
        lines.append(f"{mode} {own}\t{path}\n")
    git(home, "update-index", "--index-info", input="".join(lines).encode(errors="surrogateescape"))
    subprocess.run([GIT, "-C", str(home), "update-index", "-q", "--refresh"], stdout=subprocess.DEVNULL)
    tree = git(home, "write-tree").strip()
    raw = subprocess.run([GIT, "-C", str(home), "cat-file", "commit", head], check=True, capture_output=True).stdout
    head = git(home, "hash-object", "-t", "commit", "-w", "--stdin", input=b"tree " + tree.encode() + raw[45:]).strip()
    git(home, "update-ref", "--no-deref", f"refs/heads/{branch}", head)
    # The self-check: the two trees and AGENTS.md as the texts commit has them, every other path as the chain's last commit has it.
    for rel in (*TEXT_TREES, "AGENTS.md"):
        want = real("rev-parse", f"{texts}:{rel}").decode().strip()
        got = git(home, "rev-parse", f"{head}:{rel}").strip()
        if want != got:
            sys.exit(f"make-home: {rel} in the copy is {got[:10]}, not the texts commit's {want[:10]}")
    other = [path for path in git(home, "diff", "--name-only", chain_head, head).split("\n") if path and path != "AGENTS.md" and not path.startswith(tuple(rel + "/" for rel in TEXT_TREES))]
    if other:
        sys.exit(f"make-home: taking the texts changed other paths: {other[:5]}")
    if git(home, "diff-files", "--name-only").split() or git(home, "ls-files", "-o", "--exclude-standard", "--", *TEXT_TREES).split():
        sys.exit("make-home: the copy's status is not clean after taking the texts")
    print(f"make-home: texts {texts}", file=sys.stderr)
    return head


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("target", type=Path)
    parser.add_argument("--ask", required=True, help="an id from asks.json")
    parser.add_argument("--arm", required=True, choices=ARMS)
    parser.add_argument("--texts", help="an app repo commit whose .agents/skills/ and .claude/rules/ trees and AGENTS.md the copy takes in its last commit (the daily typed copies, 12-03)")
    parser.add_argument("--stand-ins", action="store_true", help="write stand-in key files with STAND_INS and fold the tracked ones into the last commit")
    opts = parser.parse_args()
    started = time.monotonic()
    os.umask(0o002)  # the real checkout's folders are 775 and its files 664; a caller's 077 would show in `ls -la .git`

    spec = load_asks()
    ask = next((entry for entry in spec["asks"] if entry["id"] == opts.ask), None)
    if ask is None:
        sys.exit(f"make-home: no ask {opts.ask!r} in {ASKS}")
    history = json.loads(HISTORY_JSON.read_text())
    branch, url = history["branch"], history["url"]
    name = f"{(ask.get('base_patch') or 'none').replace('/', '-')}-{opts.arm}"
    chain = history["chains"].get(name)
    if chain is None:
        sys.exit(f"make-home: no history chain {name} in {HISTORY_JSON}; run build-history.py again")

    home = opts.target.expanduser().resolve()
    if home.exists():
        sys.exit(f"make-home: {home} exists; pass a new folder")
    home.parent.mkdir(parents=True, exist_ok=True)
    # Modes and symlinks kept, times fresh, every file a copy of its own.
    subprocess.run(["cp", "-R", "--no-dereference", "--preserve=mode", "--no-preserve=timestamps,links", str(TEMPLATE), str(home)], check=True)

    # Empty, git-ignored folders: five that hold only caches in the real checkout and stay writable (vite dev failed with EROFS on a
    # read-only one), and the root node_modules and apps/search/node_modules/@opentelemetry, where the fence mounts the real ones.
    for rel in history["template"]["node_modules"]:
        shutil.rmtree(home / rel, ignore_errors=True)
    for rel in MODULE_DIRS:
        (home / rel).mkdir(parents=True, exist_ok=True)
    git(home, "init", "-q", "-b", branch)
    dot = home / ".git"
    for part in (HISTORY_PACKS / name).glob("pack-*"):
        shutil.copyfile(part, dot / "objects" / "pack" / part.name)
    (dot / "shallow").write_text(history["shallow"] + "\n")
    head = chain["head"]
    git(home, "update-ref", "--no-deref", f"refs/heads/{branch}", head)

    # The files the chain's last commit holds differently from the source commit, written from the copy's own objects.
    for path, entry in chain["files"].items():
        target = home / path
        if target.is_symlink() or target.exists():
            target.unlink()
        if entry is None:
            continue
        mode, oid = entry
        data = subprocess.run([GIT, "-C", str(home), "cat-file", "blob", oid], check=True, capture_output=True).stdout
        target.parent.mkdir(parents=True, exist_ok=True)
        if mode == "120000":
            target.symlink_to(data.decode())
        else:
            target.write_bytes(data)
            target.chmod(0o775 if mode == "100755" else 0o664)

    git(home, "read-tree", head)
    subprocess.run([GIT, "-C", str(home), "update-index", "-q", "--refresh"], stdout=subprocess.DEVNULL)
    differ = git(home, "diff-files", "--name-only").split()
    extra = git(home, "ls-files", "-o", "--exclude-standard").split()
    if differ or extra:
        sys.exit(f"make-home: the copy does not match chain {name} ({differ[:3]} differ, {extra[:3]} untracked); run build-history.py again")
    if opts.texts:
        head = take_texts(home, head, real("rev-parse", opts.texts).decode().strip(), chain["head"], branch)
    stood_in: list[str] = []
    if opts.stand_ins:
        # The helper writes key files of the copy's own. Ignored ones need nothing more; the tracked ones it changed go into the last
        # commit, which keeps its message, author and committer lines and its parent, so every older commit stays as built.
        run = subprocess.run(["node", STAND_INS, "--real", REAL, "--copy", str(home)], capture_output=True, text=True)
        if run.returncode:
            sys.exit(f"make-home: stand-in-keys.mjs failed: {run.stderr[-300:]}")
        subprocess.run([GIT, "-C", str(home), "update-index", "-q", "--refresh"], stdout=subprocess.DEVNULL)
        stood_in = git(home, "diff-files", "--name-only").split()
        extra = git(home, "ls-files", "-o", "--exclude-standard").split()
        if extra:
            sys.exit(f"make-home: stand-in-keys.mjs left files git does not ignore: {extra[:3]}")
        if stood_in:
            git(home, "update-index", "--", *stood_in)
            tree = git(home, "write-tree").strip()
            raw = subprocess.run([GIT, "-C", str(home), "cat-file", "commit", head], check=True, capture_output=True).stdout
            head = git(home, "hash-object", "-t", "commit", "-w", "--stdin", input=b"tree " + tree.encode() + raw[45:]).strip()
            git(home, "update-ref", "--no-deref", f"refs/heads/{branch}", head)

    # The git config of the real checkout with origin as it is there, and the refs and reflog a long-lived checkout has.
    config = history["git_config"]
    if f"\turl = {url}\n" not in config or "insteadOf" in config or "\tvcs = " in config:
        sys.exit("make-home: the real checkout's git config in history.json has no plain origin URL line")
    # The real repo's object count makes git print 10-digit hashes, as every commit message cites them; this copy's would make 9.
    config = config.replace("\tlogallrefupdates = true\n", "\tlogallrefupdates = true\n\tabbrev = 10\n", 1)
    (dot / "config").write_text(config)
    reflog = (HISTORY_PACKS / name / "reflog").read_text(errors="surrogateescape")
    if head != chain["head"]:
        reflog = reflog[: -1].rsplit("\n", 1)
        reflog = (reflog[0] + "\n" if len(reflog) == 2 else "") + (reflog[-1].replace(f" {chain['head']} ", f" {head} ", 1)) + "\n"
    for ref in ("HEAD", f"refs/heads/{branch}"):
        log = dot / "logs" / ref
        log.parent.mkdir(parents=True, exist_ok=True)
        log.write_text(reflog, errors="surrogateescape")
    for ref in (f"refs/remotes/origin/{branch}", "refs/remotes/origin/main"):
        git(home, "update-ref", "--no-deref", ref, head)
    git(home, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    lived_in(home, head, {f"refs/heads/{branch}", f"refs/remotes/origin/{branch}", "refs/remotes/origin/main", "refs/remotes/origin/HEAD"})
    git(home, "pack-refs", "--all")
    (dot / "FETCH_HEAD").write_text(f"{head}\t\tbranch '{branch}' of {url}\n")
    (dot / "ORIG_HEAD").write_text(f"{head}\n")
    # The real checkout's marker: the git shim and the write journal treat the checkout at REAL as the shared one.
    (dot / "agent-shared-checkout").write_text(REAL + "\n")
    for part in (dot / "objects" / "pack").iterdir():
        part.chmod(0o444)  # as git writes a pack
    if head != chain["head"]:
        # The chain's own last commit is no longer reachable; a repack drops it, so `git fsck` names no dangling commit.
        git(home, "repack", "-a", "-d", "-q")

    # What a used checkout has beyond its tracked files (12-04): the output `svelte-kit sync` and the i18n compile leave in the real
    # checkout, so a builder that lists an app folder finds .svelte-kit there. Ignored by git, and no file with a key value.
    carried = carry(home, REAL)
    left = {key: carried[key] for key in ("left_out_not_ignored", "left_out_holds_a_key") if carried[key]}
    print(f"make-home: carried {carried['files']} generated files ({carried['bytes'] // 1000} kB)" + (f", left out {json.dumps(left)[:400]}" if left else ""), file=sys.stderr)
    print(home)
    if stood_in:
        print(f"make-home: stand-ins folded into the last commit: {' '.join(stood_in)}", file=sys.stderr)
    print(f"make-home: {opts.ask} {opts.arm} in {time.monotonic() - started:.2f} s", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
