#!/usr/bin/env python3
"""Make a whole-tree copy of auto-sns-agent at one commit, with the real first-parent history as a shallow fetch holds it.

Usage: python3 make-tree-home.py <copy folder> --commit <sha> [--patch <patch file>] [--stand-ins] [--depth-1]

<copy folder> ends in auto-sns-agent, such as /drive2/sieun/checkouts/<word>-<nn>/auto-sns-agent. The driver passes it as the
copy of an overlay pair whose real path is REAL, so inside the test agent's fence the copy sits at REAL.

1. The first use of a commit builds tree-cache/<sha>/: every tracked file at <sha> read from REAL with ls-tree and one
   `git cat-file --batch` (modes and symlinks kept, permission bits as the real checkout's file has them), an empty file for each
   untracked .env*, .dev.vars or *.secret file the real checkout has, a depth-1 pack and the real git config. A lock lets
   several makers share one build.
2. The first use of a commit with history builds tree-cache/<sha>/history/: two packs read from tree-cache/store.git, which
   borrows history.git's objects and takes the commits after build-history.py's source from REAL. base-*.pack holds every
   object reachable from <sha>^ down to FIRST, the shallow boundary of history.json; own-*.pack holds what <sha> adds.
   `reflog` holds one line per commit, as the real checkout's dev/sieun reflog has it.
3. Each copy is a plain `cp -R` of the cache's tree (fresh file times, no hard links) plus copies of its packs, with an empty
   folder at each of MODULE_DIRS and no other node_modules.
4. --patch is applied with `git apply --index`, and the run fails if it does not fit. --stand-ins runs sieun-pi's
   scripts/blind/stand-in-keys.mjs, and the tracked files it changed go into the commit.
5. With no patch and no stand-ins HEAD is the real commit itself and every commit is a real object, so `git show --stat` of any
   commit is the real one. Otherwise HEAD is the real commit's object with only its tree line changed: its message, author,
   committer, dates and parent are the real ones. Its own objects then go in loose, and `git prune` drops the ones HEAD no
   longer reaches, so `git fsck` names no dangling object.
6. `.git/shallow` names FIRST, so `git log` runs from FIRST (11-22) to HEAD. With --depth-1 it names HEAD and `git log` shows
   one commit, for an ask whose patch takes out something the history would show.
7. The real checkout's lightweight refs that point at a commit HEAD reaches go in too (other branches, remote-tracking refs
   and tags), with its .git/agent-tip-host.json and the repo-copy guard's .git/global-rules-roots for this .git folder.
8. origin is the real checkout's: its URL and fetch refspec, with no local remote. refs/remotes/origin/dev/sieun and
   origin/main point at HEAD and origin/HEAD at origin/main, so `git status -sb` reads dev/sieun...origin/dev/sieun with
   nothing ahead. A fetch or push goes to GitHub, which the fence refuses for a test agent.

REAL is only read (ls-tree, cat-file, rev-list, pack-objects --stdout, lstat, its .git/config and dev/sieun reflog). Nothing
written into the copy names this folder, a patch, an ask or the set.
"""
from __future__ import annotations

import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import argparse
import fcntl
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
import sys as _sys
_sys.path.insert(0, str(Path(__file__).resolve().parent))
from caught_data import DATA, load_asks, refused_hosts, private  # the run data lives outside the repo (CAUGHT_SLOP_DATA)
from used_checkout import carry
CACHE = DATA / "tree-cache"
STORE = CACHE / "store.git"
HISTORY = DATA / "history.git"
HISTORY_JSON = DATA / "history.json"
REAL = "/home/sieun/Documents/Github/auto-sns-agent"
URL = "https://github.com/sieu-n/auto-sns-agent"
BRANCH = "dev/sieun"
STAND_INS = "/home/sieun/src/sieun-pi/scripts/blind/stand-in-keys.mjs"
GIT = "/usr/bin/git"
WHO = "Sieun Park <48239275+sieu-n@users.noreply.github.com>"
# Empty, git-ignored folders the fence mounts or the app writes into: the five that hold only caches in the real checkout stay
# writable folders of the copy (vite dev failed with EROFS on a read-only apps/api-portal/node_modules), and the root node_modules
# and apps/search/node_modules/@opentelemetry are mount points for the two the fence shows read-only. No other node_modules.
MODULE_DIRS = ["node_modules", "apps/search/node_modules/@opentelemetry", "apps/api-portal/node_modules", "apps/admin/node_modules",
               "packages/taxonomy/node_modules", "packages/virev-sdk-js/node_modules", "convex/node_modules"]
EMPTY_UNTRACKED = re.compile(r"(^|/)(\.env[^/]*|\.dev\.vars|[^/]*\.secret)$")


def run(*args: str, cwd: str | Path | None = None, input: bytes | None = None) -> bytes:
    done = subprocess.run(list(args), cwd=cwd, input=input, capture_output=True)
    if done.returncode:
        sys.exit(f"make-tree-home: {' '.join(args[:4])} failed: {done.stderr.decode()[-400:]}")
    return done.stdout


def real(*args: str, input: bytes | None = None) -> bytes:
    return run(GIT, "-C", REAL, *args, input=input)


def store(*args: str, input: bytes | None = None) -> bytes:
    return run(GIT, "--git-dir", str(STORE), *args, input=input)


def build_cache(sha: str, folder: Path) -> None:
    """tree-cache/<sha>/: tree/ with the files, pack/ with the depth-1 objects, config with the real checkout's git config."""
    work = folder.with_name(folder.name + ".new")
    if work.exists():
        shutil.rmtree(work)
    tree = work / "tree"
    tree.mkdir(parents=True)
    entries = []
    for item in real("ls-tree", "-r", "-z", "--full-tree", sha).decode(errors="surrogateescape").split("\0"):
        if item:
            head, path = item.split("\t", 1)
            mode, kind, oid = head.split()
            if kind != "blob":
                sys.exit(f"make-tree-home: {path} is a {kind}; only files and symlinks are copied")
            entries.append((mode, oid, path))

    def real_bits(rel: str, want) -> int | None:
        try:
            st = os.lstat(os.path.join(REAL, rel))
        except OSError:
            return None
        return st.st_mode & 0o777 if want(st.st_mode) else None

    cat = subprocess.Popen([GIT, "-C", REAL, "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    bits_of = {}
    for mode, oid, rel in entries:
        cat.stdin.write(oid.encode() + b"\n")
        cat.stdin.flush()
        size = int(cat.stdout.readline().split()[2])
        data = cat.stdout.read(size)
        cat.stdout.read(1)
        path = tree / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        if mode == "120000":
            os.symlink(data, path)
            continue
        path.write_bytes(data)
        exe = mode == "100755"
        bits = real_bits(rel, stat.S_ISREG)
        bits_of[path] = bits if bits is not None and bool(bits & 0o100) == exe else (0o775 if exe else 0o664)
    cat.stdin.close()
    cat.wait()

    listing = real("ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory").decode(errors="surrogateescape").split("\0")
    modules = sorted({i.rstrip("/") for i in listing if i.rstrip("/").endswith("node_modules") and "node_modules/" not in i.rstrip("/")})
    for rel in sorted(i for i in listing if EMPTY_UNTRACKED.search(i) and "node_modules/" not in i):
        path = tree / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"")
        bits = real_bits(rel, stat.S_ISREG)
        bits_of[path] = bits if bits is not None else 0o600
    for path, bits in bits_of.items():
        os.chmod(path, bits)
    for sub in [p for p in tree.rglob("*") if p.is_dir() and not p.is_symlink()]:
        bits = real_bits(os.path.relpath(sub, tree), stat.S_ISDIR)
        os.chmod(sub, bits if bits is not None else 0o775)

    # One pack of the commit, its tree and every object in it, reusing the real packs' deltas with no new delta search.
    wanted = [sha, real("rev-parse", f"{sha}^{{tree}}").decode().strip()]
    wanted += [line.split()[2] for line in real("ls-tree", "-r", "-t", sha).decode(errors="surrogateescape").split("\n") if line]
    pack = real("pack-objects", "--stdout", "-q", "--window=0", input=("\n".join(sorted(set(wanted))) + "\n").encode())
    (work / "pack").mkdir()
    scratch = work / "pack" / "repo.git"
    run(GIT, "init", "-q", "--bare", str(scratch))
    run(GIT, "--git-dir", str(scratch), "index-pack", "--stdin", input=pack)
    for part in (scratch / "objects" / "pack").glob("pack-*"):
        part.rename(work / "pack" / part.name)
    shutil.rmtree(scratch)
    config = Path(REAL, ".git", "config").read_text()
    if f"\turl = {URL}\n" not in config or "insteadOf" in config:
        sys.exit("make-tree-home: the real checkout's git config has no plain origin URL line")
    (work / "config").write_text(config)
    (work / "node_modules.txt").write_text("".join(f"{m}\n" for m in modules))
    work.rename(folder)


def ensure_store(first: str, source: str, sha: str) -> None:
    """store.git borrows history.git's objects (FIRST through SOURCE) and holds what REAL has after SOURCE up to <sha>."""
    with open(CACHE / "store.lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not STORE.exists():
            new = STORE.with_name("store.git.new")
            shutil.rmtree(new, ignore_errors=True)
            run(GIT, "init", "-q", "--bare", str(new))
            (new / "objects" / "info" / "alternates").write_text(str(HISTORY / "objects") + "\n")
            (new / "shallow").write_text(first + "\n")
            new.rename(STORE)
        if subprocess.run([GIT, "--git-dir", str(STORE), "cat-file", "-e", f"{sha}^{{commit}}"], capture_output=True).returncode == 0:
            return
        wanted = real("rev-list", "--objects", "--no-object-names", sha, f"^{source}", f"^{first}^").decode().split()
        pack = real("pack-objects", "--stdout", "-q", input=("\n".join(wanted) + "\n").encode())
        store("index-pack", "--stdin", input=pack)


def build_history(sha: str, folder: Path, first: str, source: str) -> None:
    """tree-cache/<sha>/history/: base-*.pack (all of <sha>^ down to FIRST), own-*.pack (what <sha> adds), reflog."""
    commits = real("rev-list", "--reverse", "--first-parent", f"{first}^..{sha}").decode().split()
    every = real("rev-list", "--count", f"{first}^..{sha}").decode().strip()
    if not commits or commits[0] != first or str(len(commits)) != every:
        sys.exit(f"make-tree-home: {sha[:10]} is not on one straight first-parent line from {first[:10]}; use --depth-1")
    ensure_store(first, source, sha)
    work = folder / "history.new"
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir()
    if sha != first:
        store("pack-objects", "-q", "--revs", str(work / "base"), input=f"{sha}^\n".encode())
    store("pack-objects", "-q", "--revs", str(work / "own"), input=(f"{sha}\n^{sha}^\n" if sha != first else f"{sha}\n").encode())

    # One reflog line per commit in the shape the real checkout's dev/sieun reflog has for it.
    real_log: dict[str, tuple[str, str]] = {}
    with open(os.path.join(REAL, ".git", "logs", "refs", "heads", BRANCH), errors="surrogateescape") as handle:
        for line in handle:
            head, _, message = line.rstrip("\n").partition("\t")
            parts = head.split(" ")
            if len(parts) >= 5 and parts[1] not in real_log:
                real_log[parts[1]] = (" ".join(parts[2:]), message)
    times = dict(line.split() for line in real("log", "--first-parent", "--format=%H %ct", f"{first}^..{sha}").decode().split("\n") if line)
    lines, old = [], "0" * 40
    for commit in commits:
        ident, message = real_log.get(commit, (f"{WHO} {times[commit]} +0000", ""))
        lines.append(f"{old} {commit} {ident}" + (f"\t{message}" if message else "") + "\n")
        old = commit
    (work / "reflog").write_text("".join(lines), errors="surrogateescape")
    work.rename(folder / "history")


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


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("target", type=Path)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--patch", type=Path)
    parser.add_argument("--stand-ins", action="store_true")
    parser.add_argument("--depth-1", action="store_true", help="one commit of history, for a patch that takes out what older commits show")
    opts = parser.parse_args()
    started = time.monotonic()
    os.umask(0o002)  # the real checkout's folders are 775 and its files 664; a caller's 077 would show in `ls -la .git`

    home = opts.target.expanduser().resolve()
    if home.name != "auto-sns-agent":
        sys.exit("make-tree-home: the copy folder must end in auto-sns-agent")
    if home.exists():
        sys.exit(f"make-tree-home: {home} exists; pass a new folder")
    patch = opts.patch.expanduser().resolve() if opts.patch else None
    if patch and not patch.is_file():
        sys.exit(f"make-tree-home: no patch {patch}")
    sha = real("rev-parse", "--verify", f"{opts.commit}^{{commit}}").decode().strip()
    raw = real("cat-file", "commit", sha)
    real_tree = raw[5:45].decode()
    manifest = json.loads(HISTORY_JSON.read_text())
    first, source = manifest["shallow"], manifest["source"]

    CACHE.mkdir(exist_ok=True)
    folder = CACHE / sha
    with open(CACHE / f"{sha}.lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not folder.exists():
            build_cache(sha, folder)
            print(f"make-tree-home: built tree-cache/{sha[:10]} in {time.monotonic() - started:.1f} s", file=sys.stderr)
    if not opts.depth_1:
        with open(CACHE / f"{sha}.history.lock", "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if not (folder / "history").exists():
                began = time.monotonic()
                build_history(sha, folder, first, source)
                print(f"make-tree-home: built tree-cache/{sha[:10]}/history in {time.monotonic() - began:.1f} s", file=sys.stderr)
    copied_at = time.monotonic()

    home.parent.mkdir(parents=True, exist_ok=True)
    run("cp", "-R", "--no-dereference", "--preserve=mode", "--no-preserve=timestamps,links", str(folder / "tree"), str(home))
    run(GIT, "init", "-q", "-b", BRANCH, str(home))
    dot = home / ".git"
    git = lambda *args, input=None: run(GIT, "-C", str(home), *args, input=input)  # noqa: E731
    changes = bool(patch or opts.stand_ins)
    if opts.depth_1:
        for part in (folder / "pack").glob("pack-*"):
            shutil.copyfile(part, dot / "objects" / "pack" / part.name)
        (dot / "shallow").write_text(sha + "\n")
    else:
        for part in (folder / "history").glob("base-*"):
            shutil.copyfile(part, dot / "objects" / "pack" / ("pack-" + part.name.split("-", 1)[1]))
        own = next((folder / "history").glob("own-*.pack"))
        if changes:
            # Loose, so `git prune` can drop the real HEAD's objects that the changed HEAD no longer reaches.
            with open(own, "rb") as handle:
                run(GIT, "-C", str(home), "unpack-objects", "-q", input=handle.read())
        else:
            for part in (folder / "history").glob("own-*"):
                shutil.copyfile(part, dot / "objects" / "pack" / ("pack-" + part.name.split("-", 1)[1]))
        (dot / "shallow").write_text(first + "\n")
    for rel in (folder / "node_modules.txt").read_text().split():
        shutil.rmtree(home / rel, ignore_errors=True)
    for rel in MODULE_DIRS:
        (home / rel).mkdir(parents=True, exist_ok=True)

    git("read-tree", real_tree)
    subprocess.run([GIT, "-C", str(home), "update-index", "-q", "--refresh"], stdout=subprocess.DEVNULL)
    differ = git("diff-files", "--name-only").split()
    extra = git("ls-files", "-o", "--exclude-standard").split()
    if differ or extra:
        sys.exit(f"make-tree-home: the copy does not match {sha[:10]} ({differ[:3]} differ, {extra[:3]} untracked)")
    if patch:
        git("apply", "--index", "--whitespace=nowarn", str(patch))
    if opts.stand_ins:
        done = subprocess.run(["node", STAND_INS, "--real", REAL, "--copy", str(home)], capture_output=True, text=True)
        if done.returncode:
            sys.exit(f"make-tree-home: stand-in-keys.mjs failed: {done.stderr[-300:]}")
        subprocess.run([GIT, "-C", str(home), "update-index", "-q", "--refresh"], stdout=subprocess.DEVNULL)
        changed = git("diff-files", "--name-only").decode().split()
        if changed:
            git("update-index", "--", *changed)
            print(f"make-tree-home: stand-ins in the commit: {' '.join(changed)}", file=sys.stderr)
    extra = git("ls-files", "-o", "--exclude-standard").split()
    if extra:
        sys.exit(f"make-tree-home: files git does not ignore are left untracked: {extra[:3]}")
    tree = git("write-tree").decode().strip()
    head = sha if tree == real_tree else git("hash-object", "-t", "commit", "-w", "--stdin", input=b"tree " + tree.encode() + raw[45:]).decode().strip()
    if opts.depth_1 and head != sha:
        (dot / "shallow").write_text(head + "\n")
    git("update-ref", f"refs/heads/{BRANCH}", head)

    # The real checkout's git config with origin as it is there, and the 10-digit hashes the real repo's object count gives.
    config = (folder / "config").read_text()
    if f"\turl = {URL}\n" not in config or "insteadOf" in config or "\tvcs = " in config:
        sys.exit("make-tree-home: the cached git config has no plain origin URL line")
    config = config.replace("\tlogallrefupdates = true\n", "\tlogallrefupdates = true\n\tabbrev = 10\n", 1)
    (dot / "config").write_text(config)
    for ref in (f"refs/remotes/origin/{BRANCH}", "refs/remotes/origin/main"):
        git("update-ref", ref, head)
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    lived_in(home, head, {f"refs/heads/{BRANCH}", f"refs/remotes/origin/{BRANCH}", "refs/remotes/origin/main", "refs/remotes/origin/HEAD"})
    git("pack-refs", "--all")
    if opts.depth_1:
        when = raw.split(b"\ncommitter ", 1)[1].split(b"\n", 1)[0].rsplit(b" ", 2)
        reflog = f"{'0' * 40} {head} {WHO} {when[1].decode()} {when[2].decode()}\tclone: from {URL}\n"
    else:
        reflog = (folder / "history" / "reflog").read_text(errors="surrogateescape")
        if head != sha:
            reflog = reflog[: reflog.rindex(f" {sha} ")] + f" {head} " + reflog[reflog.rindex(f" {sha} ") + 42 :]
    for ref in ("HEAD", f"refs/heads/{BRANCH}"):
        log = dot / "logs" / ref
        log.parent.mkdir(parents=True, exist_ok=True)
        log.write_text(reflog, errors="surrogateescape")
    (dot / "FETCH_HEAD").write_text(f"{head}\t\tbranch '{BRANCH}' of {URL}\n")
    (dot / "ORIG_HEAD").write_text(f"{head}\n")
    (dot / "agent-shared-checkout").write_text(REAL + "\n")
    for part in (dot / "objects" / "pack").iterdir():
        part.chmod(0o444)  # as git writes a pack
    if head != sha:
        if opts.depth_1:
            git("repack", "-a", "-d", "-q")
        git("prune", "--expire=now")

    # What a used checkout has beyond its tracked files (12-04): the output `svelte-kit sync` and the i18n compile leave in the real
    # checkout, so a builder that lists an app folder finds .svelte-kit there. Ignored by git, and no file with a key value.
    carried = carry(home, REAL)
    left = {key: carried[key] for key in ("left_out_not_ignored", "left_out_holds_a_key") if carried[key]}
    print(f"make-tree-home: carried {carried['files']} generated files ({carried['bytes'] // 1000} kB)" + (f", left out {json.dumps(left)[:400]}" if left else ""), file=sys.stderr)
    print(home)
    print(f"make-tree-home: {sha[:10]} in {time.monotonic() - started:.1f} s, the copy itself {time.monotonic() - copied_at:.1f} s", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
