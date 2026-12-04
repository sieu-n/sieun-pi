#!/usr/bin/env python3
"""One prime-sync run: make this box's Prime setup match every other box's.

1. The sieun-pi checkout on main moves to GitHub main, with its unpushed commits replayed on top and its live edits carried onto the new bytes.
   First each shared index entry that holds an older committed version of its path goes back to HEAD's, with its file when the file holds it too.
2. An installed runtime moves to origin/main when main changed a path its install-manifest.json carries, and releases nothing can read go.
3. Every home link in install-manifest.json points at the installed runtime when present, otherwise the checkout.
   This keeps Prime's extensions and dependencies outside macOS-protected source folders.
   When Prime loads user-history from the checkout, its one-file bundle is built again whenever the source changed.
4. config/settings.shared.json sets its keys in ~/.prime/agent/settings.json.
5. Global harness entries (harness_state.json) and the corrections ledger (browser-chat/corrections.json)
   merge three ways with the private state repo, one file per entry, and the newer side wins a clash.
6. When the checkout has not followed main for 10 min, the session that wrote a blocking path hears of it, and at 30 min a todo goes on the board
   of the sw factory agent that sync.json's forYouAgent names. With no forYouAgent the run logs one line and adds no todo.
   A live runtime install lock counts as a block too, and a lock whose owner is gone is removed (held_lock). The writer comes from the
   checkout's write journal, which this run turns on with .git/agent-write-journal, or from a Prime tool call that writes the path; a
   pi-host thread or job hears through pi-host, and a path with no writer found is logged as unknown and told to nobody.

Prime and the chat only read local files, so this run writes them in place, the way each of them writes:
harness_state.json by atomic replace, the ledger under the chat's <file>.lock directory.
"""
from __future__ import annotations

import difflib
import fcntl
import hashlib
import json
import os
import re
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HOME = Path.home()
CONFIG = Path(os.environ.get("PRIME_SYNC_CONFIG", HOME / ".config/prime-sync/sync.json"))
SHARE = Path(os.environ.get("PRIME_SYNC_HOME", HOME / ".local/share/prime-sync"))
BASE_REF = "refs/prime-sync/base"
SETTLE_SECONDS = float(os.environ.get("PRIME_SYNC_SETTLE", "2"))
KEY_DIR = HOME / ".config/prime-sync"


def git_env() -> dict[str, str]:
    """The process env without GIT_* keys and with every https credential helper blanked, so no git call of a run can reach GitHub
    with the owner's gh login. On 12-03 a test agent read the copy of the gh token that prime-sync then kept in ~/.config/prime-sync
    and used it on auto-sns-agent; GitHub now sees only the per-repo deploy keys of remote_env()."""
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update({"GIT_CONFIG_COUNT": "2", "GIT_CONFIG_KEY_0": "credential.helper", "GIT_CONFIG_VALUE_0": "",
                "GIT_CONFIG_KEY_1": "credential.https://github.com.helper", "GIT_CONFIG_VALUE_1": "", "GIT_TERMINAL_PROMPT": "0"})
    return env


GIT_ENV = git_env()


def deploy_key(url: str) -> Path | None:
    """~/.config/prime-sync/deploy-<repo> for git@github.com:<owner>/<repo>.git, which GitHub accepts for that one repo only."""
    match = re.fullmatch(r"git@github\.com:[\w.-]+/([\w.-]+?)(?:\.git)?", url)
    return KEY_DIR / f"deploy-{match.group(1)}" if match else None


def remote_env(url: str) -> dict[str, str]:
    """GIT_ENV plus an ssh command that offers only the repo's deploy key and ignores ~/.ssh/config, the ssh agent and other keys."""
    key = deploy_key(url)
    if key is None:
        return GIT_ENV
    ssh = (f"ssh -F /dev/null -i '{key}' -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o ConnectTimeout=30 "
           f"-o StrictHostKeyChecking=yes -o UserKnownHostsFile='{KEY_DIR / 'known_hosts'}'")
    return {**GIT_ENV, "GIT_SSH_COMMAND": ssh}


class Skip(Exception):
    """This step leaves everything as it is this run; the next run tries again. paths names what holds it, for the block watch."""

    def __init__(self, message: str, paths: list[str] | None = None):
        super().__init__(message)
        self.paths = paths or []


class Alert(Skip):
    """Like Skip, but the run reports it as an alert and exits 1, because a person has to fix origin/main."""


MAX_DROP_SHARE = 0.05
DECLARED = re.compile(r"^Deletes: (\d+) files? on purpose\.?\s*$", re.M)


def git(repo: Path, *args: str, check: bool = True, input: bytes | None = None, timeout: int = 120, env: dict | None = None) -> str:
    result = subprocess.run(["git", "-C", str(repo), *args], input=input, capture_output=True, env=env or GIT_ENV, timeout=timeout)
    if check and result.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)}: {result.stderr.decode(errors='replace').strip()}")
    return result.stdout.decode(errors="replace").strip() if result.returncode == 0 else ""


def rev(repo: Path, ref: str) -> str | None:
    return git(repo, "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}", check=False) or None


def write_atomic(path: Path, data: bytes, mode: int = 0o600) -> None:
    target = Path(os.path.realpath(path))
    try:
        mode = os.stat(target).st_mode & 0o777
    except FileNotFoundError:
        pass
    temporary = target.with_name(f"{target.name}.{os.getpid()}.prime-sync.tmp")
    try:
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
        os.chmod(temporary, mode)
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)


def load_config() -> dict:
    config = json.loads(CONFIG.read_text())
    for key in ("checkout", "stateDir", "agentDir"):
        config[key] = Path(os.path.expanduser(config[key]))
    config.setdefault("host", host_name())
    agent = config.get("forYouAgent")
    config["forYouAgent"] = agent.strip() if isinstance(agent, str) and agent.strip() else None
    return config


def host_name() -> str:
    """This box's name in sieun-pi's hosts registry (the host whose hostname is this one), else the short hostname."""
    hostname = socket.gethostname()
    names = {hostname, hostname.split(".")[0]}
    try:
        hosts = json.loads((HOME / ".config/sieun-pi/hosts.json").read_text()).get("hosts", [])
    except (OSError, ValueError):
        hosts = []
    for host in hosts:
        if isinstance(host, dict) and host.get("hostname") in names and host.get("name"):
            return host["name"]
    return hostname.split(".")[0]


# 1. Code


def pull_checkout(checkout: Path, url: str | None = None) -> str:
    """Move a checkout on main to GitHub main. Local commits are replayed on top of it and never pushed, and dirty files ride along.
    Anything that does not apply cleanly leaves the checkout as it was, and the next run tries again. url is sync.json's checkoutRepo,
    fetched with its read-only deploy key into origin/main; with none the run fetches the checkout's origin remote."""
    git(checkout, "rev-parse", "--git-dir")
    branch = git(checkout, "symbolic-ref", "--short", "-q", "HEAD", check=False)
    if branch != "main":
        return f"checkout is on {branch or 'a detached HEAD'}, not main"
    try:
        if url:
            git(checkout, "fetch", "--quiet", url, "+refs/heads/main:refs/remotes/origin/main", env=remote_env(url))
        else:
            git(checkout, "fetch", "--quiet", "origin", "main")
        via = ""
    except (RuntimeError, subprocess.TimeoutExpired) as error:
        via = fetch_from_peer(checkout, error)
    head, remote = rev(checkout, "HEAD"), rev(checkout, "origin/main")
    if head == remote:
        return f"at {head[:7]}{via}"
    if _ancestor(checkout, remote, head):
        return f"ahead of origin/main {remote[:7]} at {head[:7]}{via}"
    check_drop(checkout, head, remote)
    if _ancestor(checkout, head, remote):
        return f"pulled {head[:7]}..{remote[:7]}{via}" + move_checkout(checkout, head, remote)
    target, count = replay(checkout, head, remote)
    carried = move_checkout(checkout, head, target)
    if not count:
        return f"pulled {head[:7]}..{remote[:7]}, whose local commits origin/main already holds{via}" + carried
    return f"rebased {count} local commits from {head[:7]} onto origin/main {remote[:7]} as {target[:7]}{via}" + carried


# Each run links PEER_PATH under the home folder to its checkout, so another box reads this box's origin/main as <ssh>:<PEER_PATH>.
PEER_PATH = ".local/share/prime-sync/checkout"
PEER_SSH = "ssh -o BatchMode=yes -o ConnectTimeout=15"


def link_checkout(checkout: Path) -> list[str]:
    link = HOME / PEER_PATH
    if os.path.islink(link) and os.readlink(link) == str(checkout):
        return []
    link.parent.mkdir(parents=True, exist_ok=True)
    temporary = link.with_name(f".checkout.{os.getpid()}")
    temporary.unlink(missing_ok=True)
    temporary.symlink_to(checkout)
    os.replace(temporary, link)
    return [f"linked {link} to {checkout} for peers that cannot reach GitHub"]


def fetch_from_peer(checkout: Path, error: Exception) -> str:
    """When the GitHub fetch fails, take origin/main from the first box in hosts.json that answers over ssh, as its own run last fetched it.
    The refspec has no +, so a peer behind this box is refused. On 12-03 the Mac sat on an IPv6-only Wi-Fi, github.com has no IPv6 address,
    and every Mac fetch failed for hours while the tailnet to us-metal02 worked."""
    misses = []
    for name, ssh in peers():
        try:
            git(checkout, "fetch", "--quiet", f"{ssh}:{PEER_PATH}", "refs/remotes/origin/main:refs/remotes/origin/main",
                env={**GIT_ENV, "GIT_SSH_COMMAND": PEER_SSH}, timeout=120)
            return f", from {name}'s origin/main, because the GitHub fetch failed: {str(error)[:200]}"
        except (RuntimeError, subprocess.TimeoutExpired) as miss:
            misses.append(f"{name}: {str(miss)[-200:]}")
    raise RuntimeError(f"{error}; no peer could send main ({'; '.join(misses) or 'hosts.json names no other box with ssh'})")


def peers() -> list[tuple[str, str]]:
    """(name, ssh) of each other box in sieun-pi's hosts registry that names an ssh login."""
    try:
        hosts = json.loads((HOME / ".config/sieun-pi/hosts.json").read_text()).get("hosts", [])
    except (OSError, ValueError, AttributeError):
        return []
    me = host_name()
    return [(host["name"], host["ssh"]) for host in hosts if isinstance(host, dict) and host.get("name") and host.get("name") != me
            and isinstance(host.get("ssh"), str) and host["ssh"]]


def _paths(checkout: Path, *args: str) -> list[str]:
    return [path for path in git(checkout, *args).split("\0") if path]


def check_drop(checkout: Path, head: str, remote: str) -> None:
    """Refuse to move onto an origin/main that drops more than 5% of the tracked files since the checkout's base with it,
    unless its commits declare as many with `Deletes: <n> files on purpose` lines.
    On 10-18 at 05:34Z, 5557c587a deleted all 712 files of main, and every box moved onto it within a minute."""
    base = git(checkout, "merge-base", head, remote, check=False)
    if not base:
        return
    dropped = len(_paths(checkout, "diff-tree", "-r", "-z", "--no-renames", "--diff-filter=D", "--name-only", base, remote))
    total = len(_paths(checkout, "ls-tree", "-r", "-z", "--name-only", base))
    if dropped <= total * MAX_DROP_SHARE:
        return
    messages = git(checkout, "log", "--format=%B%x00", f"{base}..{remote}").split("\0")
    declared = sum(max((int(n) for n in DECLARED.findall(message)), default=0) for message in messages)
    if declared >= dropped:
        return
    raise Alert(f"origin/main {remote[:9]} drops {dropped} of {total} tracked files since {base[:9]}, over {MAX_DROP_SHARE:.0%}, "
                f"and its commits declare {declared} with Deletes: lines, so the checkout stays at {head[:9]}")


def replay(checkout: Path, head: str, remote: str) -> tuple[str, int]:
    """Cherry-pick the local commits that origin/main lacks onto it in the object store, without touching the worktree."""
    commits = git(checkout, "rev-list", "--reverse", "--no-merges", "--right-only", "--cherry-pick", f"{remote}...{head}").split()
    tip, count = remote, 0
    for commit in commits:
        merged = subprocess.run(["git", "-C", str(checkout), "merge-tree", "--write-tree", f"--merge-base={commit}^", tip, commit],
                                capture_output=True, env=GIT_ENV, timeout=120)
        if merged.returncode != 0:
            raise Skip(f"diverged from origin/main {remote[:7]} at {head[:7]}, and local commit {commit[:7]} conflicts with it", [f"commit {commit[:9]}"])
        tree = merged.stdout.decode().split()[0]
        if tree == git(checkout, "rev-parse", f"{tip}^{{tree}}"):
            continue
        name, email, date, committer, committer_email = git(checkout, "log", "-1", "--format=%an%x00%ae%x00%ad%x00%cn%x00%ce", "--date=raw", commit).split("\0")
        env = {**GIT_ENV, "GIT_AUTHOR_NAME": name, "GIT_AUTHOR_EMAIL": email, "GIT_AUTHOR_DATE": date,
               "GIT_COMMITTER_NAME": committer, "GIT_COMMITTER_EMAIL": committer_email}
        message = subprocess.run(["git", "-C", str(checkout), "log", "-1", "--format=%B", commit], capture_output=True, env=GIT_ENV, check=True).stdout
        tip = subprocess.run(["git", "-C", str(checkout), "commit-tree", tree, "-p", tip, "-F", "-"], input=message,
                             capture_output=True, env=env, check=True, timeout=120).stdout.decode().strip()
        count += 1
    return tip, count


def move_checkout(checkout: Path, head: str, target: str) -> str:
    """Point main at target and update the worktree like a branch switch, keeping every live edit on a path the move changes.

    A live edit is merged onto the target's bytes with git merge-file, and the old bytes go under carried/ first. A file whose edit clashes
    with the target, or that cannot be merged as text (binary, symlink, added or deleted on one side), keeps its bytes as they are, and
    pending.json keeps the base it was edited from, so retry_pending merges it on a later run. Until 11-30 a clash took the target's bytes
    when the file was older than the commit that changed it, and at 10:10Z that dropped another job's 9 live hunks in
    packages/pi-host/src/durable/prime-prompt.ts on us-metal02.
    Only a staged edit that differs from both the disk and the target, or a folder in a file's place, holds the move, and it is named.
    A held .git/index.lock skips the move before it writes, and any error before the worktree moves puts each carried file's old bytes back."""
    dirty, preset, carried, kept = [], [], [], []
    pending = read_pending()
    live = set(_paths(checkout, "diff", "--name-only", "-z", "--no-renames", "HEAD"))
    for rel, old, new in changed_paths(checkout, head, target):
        if rel not in live and (old is not None or not os.path.lexists(checkout / rel)):
            continue
        disk, staged = disk_state(checkout, rel), index_entry(checkout, rel)
        base = tuple(pending[rel]["base"]) if rel in pending else old
        if staged not in (old, new, disk) or (disk is not None and disk[0] == "dir"):
            dirty.append(rel)
        elif disk == old and staged == old:
            continue
        elif disk == new:
            preset.append((rel, old, new))
        elif (merged := carry(checkout, rel, disk, base, new)) is not None:
            carried.append((rel, old, new, disk, merged))
        else:
            preset.append((rel, old, new))
            kept.append((rel, base))
    if dirty:
        raise Skip(f"staged changes or folders on {', '.join(dirty[:10])} differ from what the move writes", dirty)
    check_index_lock(checkout)
    saved = SHARE / "carried" / f"{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{head[:9]}-{target[:9]}"
    for rel, _old, _new, disk, _merged in carried:
        if disk_state(checkout, rel) != disk:
            raise Skip(f"{rel} changed while the run read it", [rel])
        (saved / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(checkout / rel, saved / rel, follow_symlinks=False)
    moved = False
    try:
        for rel, old, new, _disk, _merged in carried:
            write_file(checkout / rel, new[0], blob(checkout, new[1]))
            preset.append((rel, old, new))
        for rel, _old, new in preset:
            set_index(checkout, rel, new)
        if subprocess.run(["git", "-C", str(checkout), "update-ref", "-m", "prime-sync: move to origin/main", "refs/heads/main", target, head],
                          capture_output=True, env=GIT_ENV).returncode != 0:
            raise Skip("main moved during the run")
        moved = True
        switched = subprocess.run(["git", "-C", str(checkout), "read-tree", "-m", "-u", head, target], capture_output=True, env=GIT_ENV, timeout=120)
        if switched.returncode != 0:
            reason = switched.stderr.decode(errors="replace").strip()
            raise Skip(f"the worktree could not move: {reason[:300]}", re.findall(r"^\t(\S.*)$", reason, re.M))
    except BaseException:
        undo_move(checkout, head, target, moved, preset, carried, saved)
        raise
    lost = []
    for rel, old, new, disk, merged in carried:
        try:
            write_file(checkout / rel, new[0], merged)
            pending.pop(rel, None)
        except OSError:
            try:
                write_file(checkout / rel, disk[0], (saved / rel).read_bytes())
                kept.append((rel, tuple(pending[rel]["base"]) if rel in pending else old))
            except OSError:
                lost.append(rel)
    for rel, base in kept:
        if base is not None:
            pending.setdefault(rel, {"base": list(base), "since": time.time()})
    write_pending(pending)
    if lost:
        raise RuntimeError(f"moved to {target[:9]}, but could not write the live edits of {', '.join(lost)} back; they are in {saved}")
    clashed, local = [rel for rel, base in kept if base is not None], [rel for rel, base in kept if base is None]
    notes = [f"carried {', '.join(c[0] for c in carried)}; old bytes in {saved}" if carried else "",
             f"left {', '.join(clashed)} as they were, because their live edits clash with main; retry_pending tries again each run" if clashed else "",
             f"kept local {', '.join(local)}" if local else ""]
    notes = [note for note in notes if note]
    return f"; {'; '.join(notes)}" if notes else ""


def check_index_lock(checkout: Path) -> None:
    """Skip the run before it writes a file when another git command holds the index; the next run tries again.
    On 11-30 at 15:55:36Z a move wrote main's bytes over 8 files with live edits, its update-index then hit `Unable to create
    .git/index.lock: File exists`, and other sessions' hunks were gone from 7 of them until a job merged them back at 16:00Z."""
    lock = checkout / git(checkout, "rev-parse", "--git-path", "index.lock")
    if lock.exists():
        raise Skip(f"another git command holds {lock}, so this run writes nothing")


def undo_move(checkout: Path, head: str, target: str, moved: bool, preset: list, carried: list, saved: Path) -> None:
    """Put each carried file's pre-run bytes back first, because they need no lock, then main and the index entries as far as git allows.
    Before 12-01 an exception between the write of main's bytes and the write of the merged text left main's bytes, and the next run saw
    nothing to carry."""
    errors = []
    for rel, _old, _new, disk, _merged in carried:
        try:
            write_file(checkout / rel, disk[0], (saved / rel).read_bytes())
        except OSError as error:
            errors.append(f"{rel}: {error}")
    try:
        if moved:
            git(checkout, "update-ref", "-m", "prime-sync: undo move", "refs/heads/main", head, target)
        for rel, old, _new in preset:
            set_index(checkout, rel, old)
    except RuntimeError as error:
        errors.append(str(error))
    if errors:
        print(f"prime-sync: the undo of the move to {target[:9]} left {'; '.join(errors)[:600]}", file=sys.stderr)


PENDING = "pending.json"


def read_pending() -> dict:
    try:
        return json.loads((SHARE / PENDING).read_text())
    except (OSError, ValueError):
        return {}


def write_pending(pending: dict) -> None:
    if pending or (SHARE / PENDING).exists():
        write_atomic(SHARE / PENDING, json.dumps(pending, indent=1).encode(), 0o644)


def retry_pending(checkout: Path, host: str) -> list[str]:
    """Merge each file a move left as it was onto HEAD's bytes, from the base its live edit started on, once the edit no longer clashes.
    A file that now matches HEAD, or whose path HEAD dropped, leaves the list. After BLOCK_ALERT_S the session that wrote it hears once,
    because until the merge its bytes undo main's change, and a commit of the file as it stands would undo it on GitHub too."""
    pending = read_pending()
    if pending:
        check_index_lock(checkout)
    notes = []
    for rel, item in list(pending.items()):
        row = git(checkout, "ls-tree", "HEAD", "--", rel)
        disk, head = disk_state(checkout, rel), (row.split()[0], row.split()[2]) if row else None
        if disk is None or head is None or disk == head:
            pending.pop(rel)
            notes.append(f"{rel} no longer waits")
            continue
        merged = carry(checkout, rel, disk, tuple(item["base"]), head)
        if merged is not None and disk_state(checkout, rel) == disk:
            write_file(checkout / rel, head[0], merged)
            pending.pop(rel)
            notes.append(f"carried {rel} onto HEAD")
        elif "told" not in item and time.time() - item["since"] >= BLOCK_ALERT_S:
            found = writer(checkout, rel)
            item["told"] = bool(found) and send(found[0], f"[prime-sync] {host}'s sieun-pi checkout {checkout} moved to GitHub main, but your live edit "
                                                         f"of {rel} clashes with main's change to it, so the file still holds the old base plus your edit. "
                                                         f"Merge main's change into it before you commit it, or the commit undoes main's change. Log: {SHARE / 'sync.log'}")
            notes.append(f"{rel} still clashes with main; {told_note(found, item['told'])}")
    write_pending(pending)
    return notes


Entry = tuple[str, str]


def heal_index(checkout: Path) -> list[str]:
    """Put each shared index entry that holds an older committed version of its path back to HEAD's.

    A commit built in a private index and moved onto main with update-ref leaves the shared index at the commit's parent for its paths.
    faa58cd5 did so at 08:26Z on 10-18. A later git command that copies the index into the worktree (a checkout or restore of a path, a
    stash that keeps the index, a failed merge) then wrote faa58cd5^'s bytes over ThroughputLine.svelte, WorkRow.svelte, app.css and
    clock.svelte.ts and deleted chat-idle-motion.test.ts, and they stayed so until 12:45Z. A file on disk that holds the same older version
    takes HEAD's bytes too. A staged or unstaged live edit, bytes no commit of the path has, stays as it is."""
    if rev(checkout, "HEAD") is None:
        return []
    check_index_lock(checkout)
    raw = git(checkout, "diff-index", "--cached", "-z", "--no-renames", "HEAD").split("\0")
    healed = []
    for meta, rel in zip(raw[0::2], raw[1::2]):
        head_mode, index_mode, head_blob, index_blob, status = meta.lstrip(":").split(" ")
        if status == "U" or "160000" in (head_mode, index_mode) or index_blob not in earlier_blobs(checkout, rel) - {head_blob}:
            continue
        head = None if head_mode == "000000" else (head_mode, head_blob)
        staged = None if index_mode == "000000" else (index_mode, index_blob)
        if disk_state(checkout, rel) == staged:
            if head is None:
                (checkout / rel).unlink()
            else:
                (checkout / rel).parent.mkdir(parents=True, exist_ok=True)
                write_file(checkout / rel, head[0], blob(checkout, head[1]))
            healed.append(f"{rel} and its file")
        else:
            healed.append(rel)
        set_index(checkout, rel, head)
    return [f"reset to HEAD from an older commit: {', '.join(healed)}"] if healed else []


def earlier_blobs(checkout: Path, rel: str) -> set[str]:
    """Every blob the path held in HEAD's history, with the all-zero id for a commit that added or deleted it."""
    rows = git(checkout, "log", "--format=", "--raw", "--no-abbrev", "HEAD", "--", rel).splitlines()
    return {blob_id for row in rows if row.startswith(":") for blob_id in row.split("\t")[0].split(" ")[2:4]}


def changed_paths(checkout: Path, old: str, new: str) -> list[tuple[str, Entry | None, Entry | None]]:
    raw = git(checkout, "diff-tree", "-r", "-z", "--no-renames", old, new).split("\0")
    rows = []
    for meta, rel in zip(raw[0::2], raw[1::2]):
        old_mode, new_mode, old_blob, new_blob, _ = meta.lstrip(":").split(" ")
        rows.append((rel, None if old_mode == "000000" else (old_mode, old_blob), None if new_mode == "000000" else (new_mode, new_blob)))
    return rows


def disk_state(checkout: Path, rel: str) -> Entry | None:
    path = checkout / rel
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return None
    if stat.S_ISLNK(info.st_mode):
        return ("120000", git(checkout, "hash-object", "--stdin", "--no-filters", input=os.readlink(path).encode()))
    if not stat.S_ISREG(info.st_mode):
        return ("dir", "")
    return ("100755" if info.st_mode & 0o111 else "100644", git(checkout, "hash-object", "--", rel))


def index_entry(checkout: Path, rel: str) -> Entry | None:
    row = git(checkout, "ls-files", "-s", "--", rel)
    if not row:
        return None
    mode, sha, _stage = row.split("\t")[0].split(" ")
    return (mode, sha)


def set_index(checkout: Path, rel: str, entry: Entry | None) -> None:
    if entry is None:
        git(checkout, "update-index", "--force-remove", "--", rel)
    else:
        git(checkout, "update-index", "--add", "--cacheinfo", f"{entry[0]},{entry[1]},{rel}")


def blob(checkout: Path, sha: str) -> bytes:
    return subprocess.run(["git", "-C", str(checkout), "cat-file", "blob", sha], capture_output=True, env=GIT_ENV, check=True, timeout=120).stdout


def write_file(path: Path, mode: str, data: bytes) -> None:
    if path.is_symlink():
        path.unlink()
    temporary = path.with_name(f"{path.name}.prime-sync.tmp")
    temporary.write_bytes(data)
    os.chmod(temporary, 0o755 if mode == "100755" else 0o644)
    os.replace(temporary, path)


def carry(checkout: Path, rel: str, disk: Entry | None, old: Entry | None, new: Entry | None) -> bytes | None:
    """The live edit on rel merged onto new's bytes, or None when it does not merge as text or a hunk clashes."""
    if disk is None or old is None or new is None or "120000" in (disk[0], old[0], new[0]) or disk[0] not in (old[0], new[0]):
        return None
    with tempfile.TemporaryDirectory(prefix="prime-sync-carry-") as folder:
        mine, base, theirs = (Path(folder) / name for name in ("mine", "base", "theirs"))
        mine.write_bytes((checkout / rel).read_bytes())
        base.write_bytes(blob(checkout, old[1]))
        theirs.write_bytes(blob(checkout, new[1]))
        merged = subprocess.run(["git", "merge-file", "-p", str(mine), str(base), str(theirs)],
                                capture_output=True, env=GIT_ENV, timeout=120)
        if merged.returncode == 0:
            return merged.stdout
        if not 0 < merged.returncode < 128:
            return None
        return merge_lines(base.read_bytes(), mine.read_bytes(), theirs.read_bytes())


def merge_lines(base: bytes, mine: bytes, theirs: bytes) -> bytes | None:
    """Both sides' line edits applied to base, or None when an edit of one side overlaps an edit of the other or both insert at one spot.
    git merge-file also calls edits on adjacent lines a conflict, and on 12-02 a live edit of line 5 next to main's edit of line 6 kept
    a file un-moved, so it read as a revert of main's change until the writer merged it by hand."""
    lines = base.splitlines(keepends=True)

    def edits(side: bytes) -> list[tuple[int, int, list[bytes]]]:
        other = side.splitlines(keepends=True)
        return [(i1, i2, other[j1:j2]) for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, lines, other, autojunk=False).get_opcodes() if tag != "equal"]

    out, at, last = [], 0, None
    for edit in sorted(edits(mine) + edits(theirs), key=lambda e: (e[0], e[1])):
        if edit == last:
            continue
        start, end, text = edit
        if last is not None and (start < at or (start == end and last[0] == last[1] == start)):
            return None
        out += lines[at:start] + text
        at, last = max(at, end), edit
    return b"".join(out + lines[at:])


def _ancestor(repo: Path, older: str, newer: str) -> bool:
    return subprocess.run(["git", "-C", str(repo), "merge-base", "--is-ancestor", older, newer], env=GIT_ENV).returncode == 0


# 2. The installed runtime


def runtime_paths(checkout: Path, ref: str) -> list[str]:
    """The paths whose change makes a new runtime: install-manifest.json, each manifest entry's source and the manifest's `carries`, which
    names what those sources import or run from outside themselves (tests/test_runtime_carries.py fails on a missing one). Until 12-01 only
    config/, skills/ and the manifest counted, so on 11-30 ten extension commits, the context-pin fix among them, waited about 4 h."""
    manifest = json.loads(git(checkout, "show", f"{ref}:install-manifest.json"))
    return sorted({"install-manifest.json", *manifest.get("carries", []), *(entry["source"] for entry in manifest["entries"] if entry.get("source"))})
NOT_A_HOST = re.compile(r"--daemon-socket \S*/daemon\.sock\b| --version$")
INSTALLING = "runtime installation"


def boot_time() -> float:
    try:
        return next(float(line.split()[1]) for line in Path("/proc/stat").read_text().splitlines() if line.startswith("btime "))
    except (OSError, StopIteration, ValueError):
        # macOS keeps sysctl in /usr/sbin, which the launchd job's PATH lacks: from 11-25 to 12-03 a dead install's lock made every Mac run
        # call this and fail with FileNotFoundError 'sysctl', so the runtime and links steps stopped until the lock went by hand.
        out = subprocess.run(["/usr/sbin/sysctl", "-n", "kern.boottime"], capture_output=True, text=True).stdout
        found = re.search(r"sec = (\d+)", out)
        return float(found.group(1)) if found else 0.0


def process_start(pid: int) -> float | None:
    """When a live pid started, to the second, or None once it is gone."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return None
    except PermissionError:
        pass
    out = subprocess.run(["ps", "-o", "lstart=", "-p", str(pid)], capture_output=True, text=True, env={**os.environ, "LC_ALL": "C"}).stdout
    try:
        return time.mktime(time.strptime(" ".join(out.split()), "%a %b %d %H:%M:%S %Y"))
    except ValueError:
        return None


def held_lock(runtime: Path, cleared: list[str] | None = None) -> dict | None:
    """The live owner of runtime/.installing as {"pid", "startedAt", "since"}, or None. A lock whose owner is gone is removed and noted in
    cleared: it predates this boot, its pid is dead, or its pid now names a process that started after the lock was written. On 11-17 install
    pid 95074 held the Mac's lock from 19:52Z through a 20:35Z reboot, and every run skipped the runtime and links until a hand removal."""
    lock = runtime / ".installing"
    try:
        made = lock.stat().st_mtime
    except FileNotFoundError:
        return None
    try:
        owner = json.loads((lock / "owner.json").read_text())
        since = datetime.fromisoformat(owner["startedAt"].replace("Z", "+00:00")).timestamp()
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        owner, since = {}, made
    pid = owner.get("pid") if isinstance(owner.get("pid"), int) and owner["pid"] > 0 else None
    start = process_start(pid) if pid else 0.0
    if since >= boot_time() and start is not None and start <= since:
        return {"pid": pid, "startedAt": owner.get("startedAt"), "since": since}
    aside = runtime / f".installing.stale-{os.getpid()}"
    try:
        lock.rename(aside)
    except FileNotFoundError:
        return None
    shutil.rmtree(aside, ignore_errors=True)
    if cleared is not None:
        cleared.append(f"cleared the stale install lock of pid {pid} from {owner.get('startedAt') or 'before boot'}")
    return None


def follow_runtime(checkout: Path, home: Path, agent_dir: Path, installer: list[str] | None) -> list[str]:
    """Install origin/main as the runtime when it changed a path the runtime carries (runtime_paths) since the installed commit, then prune releases.

    A box with no installed runtime links into the checkout and has nothing to do. A runtime on a commit that origin/main does not
    hold stays where the coordinator put it. On 10-20 the Mac kept the old ~/.prime/agent/AGENTS.md until two hand installs."""
    runtime = home / ".local/share/sieun-pi-runtime"
    current = runtime / "current"
    changes: list[str] = []
    if held_lock(runtime, changes) or not os.path.lexists(current):
        return changes
    try:
        installed = json.loads((current.resolve(strict=True) / "release.json").read_text())["sha"]
    except (OSError, ValueError, KeyError, TypeError):
        return changes
    remote = rev(checkout, "origin/main")
    if remote and remote != installed and _ancestor(checkout, installed, remote) \
            and git(checkout, "diff", "--name-only", installed, remote, "--", *runtime_paths(checkout, remote)):
        env = dict(os.environ)
        if not installer:
            node = shutil.which("node", path=os.pathsep.join([env.get("PATH", ""), str(home / ".local/bin")]))
            if not node:
                raise Alert("origin/main changed a path the runtime carries, and no node is on PATH or in ~/.local/bin to install it")
            env["PATH"] = os.pathsep.join([str(Path(node).parent), env.get("PATH", "")])
            installer = [node, str(checkout / "scripts/install-runtime.mjs")]
        done = subprocess.run([*installer, "--repo", str(checkout), "--home", str(home), "--ref", remote], capture_output=True, text=True, env=env)
        if done.returncode != 0:
            raise Alert(f"installing origin/main {remote[:9]} as the runtime failed: {(done.stderr or done.stdout).strip()[-400:]}")
        changes.append(f"installed {remote[:7]} over {installed[:7]}")
    return changes + prune_releases(runtime, agent_dir)


def activations(history: Path) -> list[tuple[str, float]]:
    """Each (sha, time) at which install-runtime's history.jsonl says a release became current, oldest first."""
    try:
        rows = [json.loads(line) for line in history.read_text().splitlines() if line.strip()]
        return [(row["sha"], datetime.fromisoformat(row["at"].replace("Z", "+00:00")).timestamp()) for row in rows]
    except (OSError, ValueError, KeyError, TypeError):
        return []


def retirements(times: list[tuple[str, float]]) -> dict[str | None, float]:
    """When each release stopped being current. Key None is the bound for a release the log never names: it was retired by the first
    logged activation at the latest. The release still current has no entry."""
    retired: dict[str | None, float] = {None: times[0][1]} if times else {}
    for index, (sha, _) in enumerate(times):
        later = [at for other, at in times[index + 1:] if other != sha]
        if later:
            retired[sha] = later[0]
        else:
            retired.pop(sha, None)
    return retired


def current_at(times: list[tuple[str, float]], at: float) -> str | None:
    """The release that was current at `at`, or None before the first logged activation."""
    return max(((when, sha) for sha, when in times if when <= at), default=(0.0, None))[1]


def processes() -> list[tuple[float, str]]:
    out = subprocess.run(["ps", "-axww", "-o", "lstart=,command="], capture_output=True, text=True, check=True, env={**os.environ, "LC_ALL": "C"}).stdout
    found = []
    for line in out.splitlines():
        match = re.match(r"\s*(\w{3} \w{3} +\d+ [\d:]{8} \d{4}) +(.*)", line)
        if match:
            found.append((time.mktime(time.strptime(" ".join(match.group(1).split()), "%a %b %d %H:%M:%S %Y")), match.group(2)))
    return found


def open_releases(releases: Path) -> set[str]:
    """The names of the release folders that a live process of this user has as its cwd, maps into memory or holds open. Linux reads
    /proc; macOS asks lsof by its full path, since the launchd job's PATH lacks /usr/sbin."""
    prefix = f"{releases.resolve()}/"
    paths: list[str] = []
    proc = Path("/proc")
    if (proc / "self").is_dir():
        for pid in proc.iterdir():
            if not pid.name.isdigit():
                continue
            try:
                if pid.stat().st_uid != os.getuid():
                    continue
                paths.append(os.readlink(pid / "cwd"))
                paths += [parts[5] for parts in (line.split(None, 5) for line in (pid / "maps").read_text().splitlines()) if len(parts) == 6]
                paths += [os.readlink(fd) for fd in (pid / "fd").iterdir()]
            except OSError:
                continue
    else:
        out = subprocess.run(["/usr/sbin/lsof", "-n", "-P", "-w", "-u", str(os.getuid()), "-Fn"], capture_output=True, text=True).stdout
        paths = [line[1:] for line in out.splitlines() if line.startswith("n")]
    return {path[len(prefix):].split("/")[0] for path in paths if path.startswith(prefix)}


KERNEL = re.compile(r" -m rlm\.repl\b")
# Soft: a retired release stays at least this long whatever else holds it, since disk room is no concern (c187).
KEEP_RETIRED_S = 24 * 3600


def prune_releases(runtime: Path, agent_dir: Path) -> list[str]:
    """Delete a release nothing can still read. A release stays while any of these holds:
    - it is current, or the one before it, or it was retired less than KEEP_RETIRED_S ago;
    - a link in the agent folder, a kernel .pth pin or a process command line names it;
    - a live process of this user has its cwd, a memory map or an open file in it (open_releases);
    - a Python kernel (`-m rlm.repl`) started while it was current, since a kernel imports its skills from the release current at its
      start and reads files beside them for as long as it lives;
    - a Prime process that hosts sessions started before it was retired, since a session that loaded an extension from a release spawns
      helpers from that release's path later. The Prime supervisor and a `--version` probe host no session.
    On 12-04 at 22:49Z the old rule, which knew only the last two kinds of process, deleted bcb3803 70 min after it was retired, while a live
    kernel had imported aside_browser from it, and that kernel's box browser failed with 'the box runner is not installed'."""
    releases = runtime / "releases"
    if held_lock(runtime) or not releases.is_dir():
        return []
    current = (runtime / "current").resolve()
    times = activations(runtime / "history.jsonl")
    retired = retirements(times)
    running = processes()
    hosts = [start for start, command in running if Path(command.split(" ")[0]).name == "prime-agent" and not NOT_A_HOST.search(command)]
    kernels = {current_at(times, start) for start, command in running if KERNEL.search(command)}
    held = [command for _, command in running]
    for path in [*agent_dir.glob("*"), *agent_dir.glob("skills/*"), *agent_dir.glob("extensions/*")]:
        if path.is_symlink():
            held.append(os.readlink(path))
    held += [pth.read_text(errors="replace") for pth in agent_dir.glob("kernel-venv/lib/python*/site-packages/*.pth")]
    names = "\n".join(held)
    previous = max(((at, sha) for sha, at in retired.items() if sha), default=(0.0, None))[1]
    now = time.time()
    candidates = []
    for release in sorted(releases.iterdir()):
        at = retired.get(release.name, retired.get(None))
        if release == current or release.name == previous or at is None or now - at < KEEP_RETIRED_S or str(release) in names \
                or release.name in kernels or (None in kernels and release.name not in retired) or any(start <= at for start in hosts):
            continue
        candidates.append(release)
    used = open_releases(releases) if candidates else set()
    removed = []
    for release in candidates:
        if release.name not in used:
            shutil.rmtree(release)
            removed.append(f"removed release {release.name[:7]}")
    return removed


# 3. Links


def remove_path(path: Path) -> None:
    if path.is_symlink() or path.is_file():
        path.unlink()
    elif path.is_dir():
        shutil.rmtree(path)


def link_manifest(checkout: Path, home: Path, agent_dir: Path) -> list[str]:
    runtime = home / ".local/share/sieun-pi-runtime"
    owner = held_lock(runtime)
    if owner:
        who = f" by pid {owner['pid']} since {owner['startedAt']}" if owner["pid"] else ""
        text = f"{INSTALLING}{who} is in progress; resource links stay as they are"
        minutes = int((time.time() - owner["since"]) // 60)
        if minutes * 60 >= FORYOU_S:
            raise Alert(f"{text}, {minutes} min now, and its process still runs")
        raise Skip(text)
    source_root = checkout
    current = runtime / "current"
    if os.path.lexists(current):
        try:
            source_root = current.resolve(strict=True)
            release = json.loads((source_root / "release.json").read_text())
            if Path(release["source"]).resolve() != checkout.resolve():
                raise ValueError("the runtime belongs to another source checkout")
            if not source_root.is_relative_to(runtime / "releases"):
                raise ValueError("the runtime is outside its releases directory")
        except (OSError, ValueError, KeyError, TypeError) as error:
            raise Alert(f"installed runtime is invalid; resource links stay as they are: {error}") from error
    manifest = json.loads((source_root / "install-manifest.json").read_text())
    changes = []
    wanted_skills = set()
    for entry in manifest["entries"]:
        if entry["kind"] != "link" or entry.get("scope") != "home":
            continue
        source, target = source_root / entry["source"], home / entry["target"]
        if target.parent == agent_dir / "skills":
            wanted_skills.add(target.name)
        if not source.exists():
            continue
        if target.is_symlink() and os.readlink(target) == str(source):
            continue
        if target.exists() or target.is_symlink():
            remove_path(target)
        target.parent.mkdir(parents=True, exist_ok=True)
        os.symlink(source, target)
        changes.append(f"linked {entry['target']}")
    skills = agent_dir / "skills"
    if skills.is_dir():
        for path in skills.iterdir():
            if path.name in wanted_skills or not path.is_symlink():
                continue
            if os.readlink(path).startswith((str(checkout) + os.sep, str(runtime / "releases") + os.sep)):
                path.unlink()
                changes.append(f"unlinked skills/{path.name}")
    return changes


# 3b. The user-history extension bundle
EXTENSION = "legacy/prime/user-history"


def bundle_fresh(component: Path) -> bool:
    """The twin of freshBundle in src/extension-bundle.ts: the record's inputs still hash to its digest, and the bundle it names exists."""
    try:
        record = json.loads((component / "src/extension.bundle.json").read_text())
        digest = hashlib.sha256()
        for name in record["inputs"]:
            digest.update(name.encode() + b"\0" + (component / name).read_bytes() + b"\0")
        return digest.hexdigest() == record["digest"] and (component / f"src/extension.{record['digest'][:16]}.bundle.mjs").is_file()
    except (OSError, ValueError, KeyError, TypeError):
        return False


def build_bundle(checkout: Path, agent_dir: Path) -> str:
    """Build the checkout's user-history bundle again when Prime loads the extension from this checkout and the source changed since the last build.
    extension/entry.ts loads the bundle only while it matches the source, so a stale or failed build makes workers load the source, as before.
    On us-metal02 on 11-08 the source cost 0.42 CPU-s of each worker start on a warm jiti cache and 7.7 CPU-s on a cold one, the bundle 0.25 (p1485).
    An installed runtime builds its own bundle (scripts/install-runtime.mjs)."""
    component = checkout / EXTENSION
    link = agent_dir / "extensions/user-history"
    script = component / "src/build-extension-bundle.ts"
    if not script.is_file() or not link.is_symlink() or os.path.realpath(link) != os.path.realpath(component) or bundle_fresh(component):
        return ""
    node = next((str(p) for p in (HOME / ".local/node/bin/node", HOME / ".local/bin/node") if p.exists()), None) or shutil.which("node")
    if not node:
        return "not built: no node on PATH or in ~/.local/bin, so workers load extension/index.ts"
    result = subprocess.run([node, str(script)], cwd=component, capture_output=True, text=True, timeout=120)
    if result.returncode != 0:
        return f"not built (exit {result.returncode}), so workers load extension/index.ts until the source builds"
    return result.stdout.strip()


# 4. Shared settings


def apply_settings(checkout: Path, agent_dir: Path) -> list[str]:
    shared_file = checkout / "config/settings.shared.json"
    if not shared_file.exists():
        return []
    shared = json.loads(shared_file.read_text())
    path = agent_dir / "settings.json"
    settings = json.loads(path.read_text()) if path.exists() else {}
    changed = [key for key, value in shared.items() if settings.get(key) != value]
    if changed:
        settings.update(shared)
        write_atomic(path, (json.dumps(settings, indent=2, ensure_ascii=False) + "\n").encode())
    return [f"set {key}" for key in changed]


# 4b. Queue modes of loaded sessions
# Prime reads steeringMode and followUpMode from settings.json only when it loads a session, so a chat that stays loaded for days keeps the old
# mode. modes.json holds the values this box last set on its loaded sessions, so a change goes out once, and a run that fails tries again. A box
# with no daemon reader sets nothing, and its sessions take the mode when they next load.
LIVE_MODES = ("steeringMode", "followUpMode")


def push_modes(checkout: Path) -> list[str]:
    shared_file = checkout / "config/settings.shared.json"
    if not shared_file.exists():
        return []
    shared = json.loads(shared_file.read_text())
    record = SHARE / "modes.json"
    pushed = json.loads(record.read_text()) if record.exists() else {}
    due = {key: shared[key] for key in LIVE_MODES if key in shared and pushed.get(key) != shared[key]}
    if not due:
        return []
    reader = daemon_reader()
    if not reader:
        return []
    result = subprocess.run([*reader, "modes", *(f"{key}={value}" for key, value in due.items())], capture_output=True, timeout=READER_S)
    if result.returncode != 0:
        raise RuntimeError(result.stderr.decode(errors="replace").strip()[-300:] or f"daemon-cli modes exited {result.returncode}")
    counts = json.loads(result.stdout)
    write_atomic(record, json.dumps({**pushed, **due}).encode(), 0o644)
    return [f"set {', '.join(f'{key} {value}' for key, value in due.items())} on {counts['set']} of {counts['sessions']} loaded sessions"]


# 5. Harness entries and the corrections ledger


def canonical(value) -> bytes:
    return (json.dumps(value, indent=1, ensure_ascii=False, sort_keys=True) + "\n").encode()


def harness_files(state: dict) -> dict[str, bytes]:
    files = {}
    for kind, records in state.get("entries", {}).items():
        for entry_id, entry in records.items():
            files[f"harness/{kind}/{entry_id}.json"] = canonical(entry)
    for event in state.get("refinements", []):
        key = hashlib.sha1(f"{event.get('id')}|{event.get('created_at')}".encode()).hexdigest()[:12]
        files[f"harness/refinements/{event.get('id')}-{key}.json"] = canonical(event)
    return files


def ledger_files(ledger: dict) -> dict[str, bytes]:
    return {f"corrections/{entry['id']}.json": canonical(entry) for entry in ledger.get("corrections", [])}


def stamp(data: bytes) -> str:
    value = json.loads(data)
    stamps = [value.get("updated_at"), value.get("created_at"), value.get("at")]
    stamps += [repeat.get("at") for repeat in value.get("repeats", []) if isinstance(repeat, dict)]
    return max((s for s in stamps if isinstance(s, str)), default="")


def merge(local: dict, base: dict | None, remote: dict) -> dict:
    """Three-way merge of path -> bytes. A side that changed since base wins; when both changed, the newer stamp wins.

    base None means this box never synced: the shared state wins where both sides hold a path, and a path
    only this box holds is added, so joining never deletes another box's entry or this box's own one."""
    if base is None:
        base = {} if not remote else {path: data for path, data in local.items() if path in remote}
    merged = {}
    for path in set(local) | set(remote) | set(base):
        mine, theirs, old = local.get(path), remote.get(path), base.get(path)
        if mine == theirs or theirs == old:
            pick = mine
        elif mine == old:
            pick = theirs
        elif mine is None or theirs is None:
            pick = mine if mine is not None else theirs
        else:
            pick = mine if stamp(mine) > stamp(theirs) else theirs
        if pick is not None:
            merged[path] = pick
    return merged


def guard_deletions(name: str, remote: dict, merged: dict) -> None:
    # Hard limit, data integrity: a truncated or reset local file must not delete every box's entries in one run.
    removed = sum(1 for path in remote if path not in merged)
    if remote and removed * 2 > len(remote):
        raise Skip(f"{name} would delete {removed} of {len(remote)} shared entries")


def read_tree(repo: Path, ref: str) -> dict[str, bytes]:
    listing = git(repo, "ls-tree", "-r", "-z", ref)
    blobs = []
    for line in filter(None, listing.split("\0")):
        meta, path = line.split("\t", 1)
        blobs.append((path, meta.split()[2]))
    if not blobs:
        return {}
    out = subprocess.run(["git", "-C", str(repo), "cat-file", "--batch"], input="".join(f"{sha}\n" for _, sha in blobs).encode(),
                         capture_output=True, env=GIT_ENV, check=True, timeout=120).stdout
    files, offset = {}, 0
    for path, _ in blobs:
        header_end = out.index(b"\n", offset)
        size = int(out[offset:header_end].split()[2])
        files[path] = out[header_end + 1:header_end + 1 + size]
        offset = header_end + 1 + size + 1
    return files


def subset(files: dict[str, bytes], prefix: str) -> dict[str, bytes]:
    return {path: data for path, data in files.items() if path.startswith(prefix)}


def harness_from(files: dict[str, bytes], current: dict) -> dict:
    entries = {kind: {} for kind in current.get("entries", {})}
    order = {kind: list(records) for kind, records in current.get("entries", {}).items()}
    loaded = {}
    for path, data in files.items():
        _, kind, name = path.split("/", 2)
        if kind != "refinements":
            loaded.setdefault(kind, {})[name[:-len(".json")]] = json.loads(data)
    for kind, records in loaded.items():
        known = [entry_id for entry_id in order.get(kind, []) if entry_id in records]
        fresh = sorted((entry_id for entry_id in records if entry_id not in set(known)), key=lambda i: records[i].get("created_at", ""))
        entries[kind] = {entry_id: records[entry_id] for entry_id in known + fresh}
    refinements = sorted((json.loads(data) for path, data in files.items() if path.startswith("harness/refinements/")),
                         key=lambda event: (event.get("created_at", ""), event.get("id", "")))
    return {"schema": current.get("schema", 1), "entries": entries, "refinements": refinements}


def ledger_from(files: dict[str, bytes]) -> dict:
    def order(entry):
        digits = entry["id"].lstrip("c")
        return (int(digits) if digits.isdigit() else 10 ** 9, entry["id"])
    return {"corrections": sorted((json.loads(data) for data in files.values()), key=order)}


class LedgerLock:
    """The chat's lock for one JSON file: a <file>.lock directory holding the owner's pid (locked-json.ts)."""

    def __init__(self, path: Path):
        self.lock = Path(str(path) + ".lock")

    def __enter__(self):
        deadline = time.time() + 3
        while True:
            try:
                self.lock.mkdir(mode=0o700)
                (self.lock / "pid.tmp").write_text(str(os.getpid()))
                os.replace(self.lock / "pid.tmp", self.lock / "pid")
                return self
            except FileExistsError:
                if time.time() > deadline:
                    raise Skip(f"{self.lock.name} is held")
                time.sleep(0.05)

    def __exit__(self, *exc):
        shutil.rmtree(self.lock, ignore_errors=True)


def sync_state(config: dict) -> list[str]:
    repo, agent_dir, host = config["stateDir"], config["agentDir"], config["host"]
    harness_path = agent_dir / "harness/harness_state.json"
    ledger_path = agent_dir / "browser-chat/corrections.json"
    url = config.get("stateRepo") or "origin"
    git(repo, "fetch", "--quiet", url, "+refs/heads/*:refs/remotes/origin/*", env=remote_env(url))
    remote_head = rev(repo, "origin/main")
    remote = read_tree(repo, remote_head) if remote_head else {}
    base_head = rev(repo, BASE_REF)
    base = read_tree(repo, base_head) if base_head else None
    notes = []

    merged = {}
    if harness_path.exists():
        before = harness_path.stat().st_mtime_ns
        current = json.loads(harness_path.read_bytes())
        local = harness_files(current)
        part = merge(local, None if base is None else subset(base, "harness/"), subset(remote, "harness/"))
        guard_deletions("harness", subset(remote, "harness/"), part)
        if part != local:
            written = harness_from(part, current)
            body = json.dumps(written, indent=2, ensure_ascii=False).encode()
            with LedgerLock(harness_path):
                if harness_path.stat().st_mtime_ns != before:
                    raise Skip("harness_state.json changed during the merge")
                write_atomic(harness_path, body)
            time.sleep(SETTLE_SECONDS)
            if harness_path.read_bytes() != body:
                raise Skip("Prime rewrote harness_state.json right after the merge")
            notes.append(f"harness: {_diff(local, part)}")
        merged.update(part)
    else:
        merged.update(subset(remote, "harness/"))

    if ledger_path.parent.is_dir():
        with LedgerLock(ledger_path):
            current = json.loads(ledger_path.read_bytes()) if ledger_path.exists() else {"corrections": []}
            local = ledger_files(current)
            part = merge(local, None if base is None else subset(base, "corrections/"), subset(remote, "corrections/"))
            guard_deletions("corrections", subset(remote, "corrections/"), part)
            if part != local:
                write_atomic(ledger_path, json.dumps(ledger_from(part), ensure_ascii=False, separators=(",", ":")).encode())
                notes.append(f"corrections: {_diff(local, part)}")
        merged.update(part)
    else:
        merged.update(subset(remote, "corrections/"))

    if merged != remote:
        commit = commit_tree(repo, merged, remote_head, host)
        pushed = subprocess.run(["git", "-C", str(repo), "push", "--quiet", url, f"{commit}:refs/heads/main"], capture_output=True, env=remote_env(url), timeout=120)
        if pushed.returncode != 0:
            raise Skip(f"push lost a race: {pushed.stderr.decode(errors='replace').strip()[:200]}")
        git(repo, "update-ref", "refs/remotes/origin/main", commit)
        notes.append(f"pushed {_diff(remote, merged)} as {commit[:7]}")
        remote_head = commit
    if remote_head and remote_head != base_head:
        git(repo, "update-ref", BASE_REF, remote_head)
    return notes


def commit_tree(repo: Path, files: dict[str, bytes], parent: str | None, host: str) -> str:
    ref = "refs/prime-sync/next"
    stream = [f"commit {ref}\ncommitter prime-sync {host} <prime-sync@{host}> {int(time.time())} +0000\n".encode()]
    message = f"sync from {host}".encode()
    stream.append(b"data %d\n%s\n" % (len(message), message))
    if parent:
        stream.append(f"from {parent}\n".encode())
    stream.append(b"deleteall\n")
    for path in sorted(files):
        stream.append(b"M 100644 inline %s\ndata %d\n%s\n" % (path.encode(), len(files[path]), files[path]))
    subprocess.run(["git", "-C", str(repo), "fast-import", "--quiet", "--force"], input=b"".join(stream), capture_output=True, env=GIT_ENV, check=True, timeout=120)
    commit = git(repo, "rev-parse", ref)
    git(repo, "update-ref", "-d", ref)
    return commit


def _diff(before: dict, after: dict) -> str:
    added = sum(1 for path in after if path not in before)
    removed = sum(1 for path in before if path not in after)
    changed = sum(1 for path in after if path in before and before[path] != after[path])
    return f"{added} added, {changed} changed, {removed} removed"


# 6. The block watch


# The AI harness chat asked on 10-18 for asa-mac-sync's two steps here: the session that wrote a blocking path hears of it after 10 min,
# and its own For you list gets one todo after 30 min. The Mac's checkout sat at 461986e from 08:26Z to 10:45Z that day with nobody told.
# The todo goes to the agent that owns sieun-pi, named per box in sync.json's forYouAgent; the code names no chat or agent (c281).
BLOCK_ALERT_S = int(os.environ.get("PRIME_SYNC_BLOCK_ALERT_S") or 600)
FORYOU_S = int(os.environ.get("PRIME_SYNC_FORYOU_S") or 1800)
PRIME_BIN = os.environ.get("PRIME_SYNC_PRIME_BIN") or str(HOME / ".local/share/prime-agent/bin/prime-agent")
TRANSCRIPTS = Path(os.environ.get("PRIME_SYNC_TRANSCRIPTS") or HOME / ".prime/agent")
SESSION_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
WRITES = re.compile(r"'w'|\\\"w\\\"|write_text|write_bytes|old_str|sed -i|--write|\bcp |\bmv |checkout |git apply|tee | > ")
FOLLOWING = ("at ", "pulled ", "rebased ", "ahead of ")


def watch_block(report: dict, config: dict, paths: list[str]) -> None:
    """Tell the session that wrote each blocking path once the checkout has not followed main for BLOCK_ALERT_S,
    and put one plan step on the forYouAgent's board at FORYOU_S, which the first run that follows main marks done.
    It only tells: a live edit stays until its session commits it or puts it back."""
    path = SHARE / "blocked.json"
    try:
        state = json.loads(path.read_text())
    except (OSError, ValueError):
        state = {}
    code, now = str(report.get("code", "")), time.time()
    if code.startswith(FOLLOWING) and INSTALLING in str(report.get("links")):
        code = str(report["links"])
    if code.startswith(FOLLOWING):
        # A close that got no answer keeps the state, so the next run tries again and the step never stays open after its cause is gone.
        if close_item(report, config, state):
            state = {}
    else:
        state.setdefault("since", now)
        minutes = int((now - state["since"]) // 60)
        owners = state.setdefault("owners", {})
        if now - state["since"] >= BLOCK_ALERT_S:
            for rel in paths:
                if rel in owners:
                    continue
                found = writer(config["checkout"], rel)
                told = bool(found) and send(found[0], f"[prime-sync] {config['host']}'s sieun-pi checkout {config['checkout']} has not followed GitHub main "
                                                       f"for {minutes} min, because your session last wrote {rel} at {time.strftime('%H:%M:%SZ', time.gmtime(found[1]))} "
                                                       f"and the run stops on it ({code[:300]}). Please commit it or put it back to HEAD. "
                                                       f"prime-sync never drops it on its own. Log: {SHARE / 'sync.log'}")
                owners[rel] = {"session": found and found[0], "told": told}
                report.setdefault("watch", []).append(f"{rel} blocks the pull; {told_note(found, told)}")
        if now - state["since"] >= FORYOU_S and not state.get("step") and not state.get("todo") and not state.get("untold"):
            if config["forYouAgent"]:
                state["step"] = add_step(report, config, minutes, code, owners)
            else:
                state["untold"] = True
                report.setdefault("watch", []).append(f"no board step: {CONFIG} names no forYouAgent, the sw factory agent whose board gets it")
    write_atomic(path, json.dumps(state).encode(), 0o644)


# sieun-pi's daemon reader (legacy/prime/user-history/src/daemon-cli.mjs) in the installed runtime or chat release. prime-agent's CLI waits a fixed
# 3 s for the daemon's hello, and on 10-22 65 of 108 probes on us-metal02 got it after 3 to 7 s; the reader waits 30 s and tries a failed hello
# once more. PRIME_SYNC_PRIME_BIN, or a box with no reader, sends through the CLI, where a missed hello is tried once more.
READER_ROOTS = (HOME / ".local/share/sieun-pi-runtime/current", HOME / ".local/share/sieun-pi-chat/current")
READER_S = 120  # the reader's own longest send: two tries of a 30 s connect and a 30 s hello, then a 30 s answer, the client's default
HANDSHAKE_MISSES = (b"waiting for the Prime Agent daemon handshake", b"connecting to the Prime Agent daemon")


def daemon_reader() -> list[str] | None:
    """`node daemon-cli.mjs` from the first root that has it with its tsx, or None."""
    if os.environ.get("PRIME_SYNC_PRIME_BIN"):
        return None
    node = next((str(p) for p in (HOME / ".local/node/bin/node", HOME / ".local/bin/node") if p.exists()), None) or shutil.which("node")
    script = next((root / "legacy/prime/user-history/src/daemon-cli.mjs" for root in READER_ROOTS
                   if (root / "legacy/prime/user-history/src/daemon-cli.mjs").is_file() and (root / "legacy/prime/user-history/node_modules/tsx").is_dir()), None)
    return [node, str(script)] if node and script else None


def told_note(found: tuple[str, float] | None, told: bool) -> str:
    if not found:
        return "its writer is unknown, so nobody was told"
    return f"told session {found[0]}" if told else f"session {found[0]} wrote it but could not be told"


# pi-host keeps each durable thread in <id>.sqlite here, and a kernel journals as PI_HOST_SESSION_ID: the thread id for its own
# conversation and <thread>-<conversation> for a job (pi-host agent-profile.ts harnessSessionOf). Prime's daemon knows neither (c93).
PI_HOST_THREADS = Path(os.environ.get("PRIME_SYNC_PI_HOST_THREADS") or HOME / ".prime/agent/pi-host/durable/threads")
PI_HOST_JOB = re.compile(r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-(\d+)")


def pi_notice() -> tuple[list[str], Path | None] | None:
    """(`node --import tsx pi-thread-message.ts notice`, its folder) from the first root that has it with its tsx, or PRIME_SYNC_PI_NOTICE's command."""
    if os.environ.get("PRIME_SYNC_PI_NOTICE"):
        return [os.environ["PRIME_SYNC_PI_NOTICE"]], None
    node = next((str(p) for p in (HOME / ".local/node/bin/node", HOME / ".local/bin/node") if p.exists()), None) or shutil.which("node")
    folder = next((root / "legacy/prime/user-history" for root in READER_ROOTS
                   if (root / "legacy/prime/user-history/src/pi-thread-message.ts").is_file() and (root / "legacy/prime/user-history/node_modules/tsx").is_dir()), None)
    return ([node, "--import", "tsx", str(folder / "src/pi-thread-message.ts"), "notice"], folder) if node and folder else None


def send(session: str, text: str) -> bool:
    """Tells a Prime session through its daemon, and a pi-host thread or a job's thread through pi-host. True once it was handed over."""
    job = PI_HOST_JOB.fullmatch(session)
    if job or (PI_HOST_THREADS / f"{session}.sqlite").exists():
        notice = pi_notice()
        thread = job.group(1) if job else session
        message = f"{text}\n\nThe write came from your job {thread}:{job.group(2)}, so pass this on to it." if job else text
        if not notice:
            return False
        try:
            result = subprocess.run(notice[0], input=json.dumps({"to": thread, "message": message, "from": {"id": "prime-sync", "name": "prime-sync"}}).encode(),
                                    capture_output=True, timeout=READER_S, cwd=notice[1])
            return json.loads(result.stdout.decode().strip().splitlines()[-1]).get("delivered") is True
        except (OSError, subprocess.TimeoutExpired, ValueError, IndexError, AttributeError):
            return False
    reader = daemon_reader()
    command, timeout, tries = ([*reader, "send", session, text], READER_S, 1) if reader else ([PRIME_BIN, "send", session, text], 60, 2)
    try:
        for _ in range(tries):
            result = subprocess.run(command, capture_output=True, timeout=timeout)
            if result.returncode == 0:
                return True
            if not any(miss in result.stderr for miss in HANDSHAKE_MISSES):
                return False
        return False
    except (OSError, subprocess.TimeoutExpired):
        return False


def chat_url() -> str:
    """apps/chat as this box reaches it, as pi-thread-message.ts chatUrl reads it: PI_HOST_CHAT_URL, else the agent relay's chat proxy on 127.0.0.1."""
    if os.environ.get("PI_HOST_CHAT_URL"):
        return os.environ["PI_HOST_CHAT_URL"].rstrip("/")
    try:
        port = json.loads((HOME / ".config/pi-host-relay/relay.json").read_text()).get("chatProxyPort", 7792)
    except (OSError, ValueError):
        port = 7792
    return f"http://127.0.0.1:{port}"


def board_ops(report: dict, agent: str, ops: list[dict]) -> str:
    """Applies chat_board ops as the agent to a sw factory agent's board (apps/chat POST /api/agents/:id/board). Its summaries, one per line,
    or after it put the failure in the report's watch lines, "refused: <why>" for a 4xx answer, such as a todo the owner removed, and "" for
    no answer, which the next run tries again."""
    url = f"{chat_url()}/api/agents/{urllib.parse.quote(agent)}/board"
    request = urllib.request.Request(url, data=json.dumps({"ops": ops, "actor": "agent"}).encode(), headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            return "\n".join(json.loads(response.read()).get("summaries", []))
    except urllib.error.HTTPError as error:
        failure = f"{error.code} {error.read().decode(errors='replace')[:300]}"
        if 400 <= error.code < 500:
            report.setdefault("watch", []).append(f"board write to {agent} at {url} was refused: {failure}")
            return f"refused: {failure}"
    except (OSError, ValueError, AttributeError) as error:
        failure = f"{type(error).__name__}: {error}"
    report.setdefault("watch", []).append(f"board write to {agent} at {url} failed: {failure}")
    return ""


def add_step(report: dict, config: dict, minutes: int, code: str, owners: dict) -> str | None:
    """A plan step on the forYouAgent's board, whose agent can fix the block and whose step the sync closes itself. Until 12-04 this was a
    For you todo that asked the owner, and an agent cannot take an unanswered ask off: t19 on agent factory's board stayed open after the
    Mac followed main again on 12-04 at 15:10Z, because apps/chat refused the check-off ("t19 asks the owner and he has not answered")."""
    who = "; ".join(f"session {v['session']} wrote {rel}" + (" and was told" if v["told"] else "") for rel, v in owners.items() if v["session"])
    held = ", ".join(list(owners)[:3]) or code[:300]
    note = (f"Done when: prime-sync on {config['host']} reports its checkout at GitHub main; it marks this step done itself.\n"
            f"Held up for {minutes} min by {held}. {(who[0].upper() + who[1:] + '.') if who else 'No session could be found for it.'} "
            f"Log: {SHARE / 'sync.log'} on {config['host']}.")
    out = board_ops(report, config["forYouAgent"], [{"op": "plan_add", "text": f"The {config['host']} copy of sieun-pi follows GitHub main again",
                                                      "status": "todo", "note": note}])
    found = re.search(r"[Aa]dded (p\d+)", out)
    return found.group(1) if found else None


def close_item(report: dict, config: dict, state: dict) -> bool:
    """Marks the step add_step made done, or withdraws a todo an older sync.py added. True once apps/chat took it or no longer holds it."""
    if not config["forYouAgent"] or not (state.get("step") or state.get("todo")):
        return True
    if state.get("step"):
        op, gone = {"op": "plan_update", "id": state["step"], "status": "done"}, f"No plan item {state['step']} "
    else:
        op, gone = {"op": "todo_update", "id": state["todo"], "done": True,
                    "why": f"The {config['host']} copy of sieun-pi follows GitHub main again, so nothing is left to do."}, f"No todo {state['todo']} "
    out = board_ops(report, config["forYouAgent"], [op])
    return bool(out) and (not out.startswith("refused: ") or gone in out)


# kernel-journal.py (packages/sieun-rules) records each Python write into a checkout whose .git/agent-write-journal names it, Prime and
# pi-host kernels alike, as {"session_id", "path", "ts", "blob"} lines in <checkout>/.cache/agent-writes/<UTC day>/<session>.jsonl.
JOURNAL_MARKER = "agent-write-journal"


def mark_journal(checkout: Path) -> list[str]:
    """Writes .git/agent-write-journal so kernels journal their writes here. A kernel reads it at its first write into the checkout."""
    marker, real = checkout / ".git" / JOURNAL_MARKER, os.path.realpath(checkout)
    if not marker.parent.is_dir():
        return []
    try:
        if marker.read_text().split("\n", 1)[0] == real:
            return []
    except OSError:
        pass
    marker.write_text(real + "\n")
    return [f"marked {real} for the write journal"]


def journal_writes(checkout: Path, rel: str, mtime: float) -> list[tuple[str, float, str | None]]:
    """(session, time, blob) of each journal record of rel from the UTC days of the file's mtime and two seconds later."""
    root = Path(os.environ.get("AGENT_WRITES_ROOT") or checkout / ".cache/agent-writes")
    found = []
    for day in sorted({time.strftime("%Y-%m-%d", time.gmtime(at)) for at in (mtime, mtime + 2)}):
        for file in sorted((root / day).glob("*.jsonl")):
            try:
                lines = file.read_bytes().splitlines()
            except OSError:
                continue
            for raw in lines:
                if rel.encode() not in raw:
                    continue
                try:
                    row = json.loads(raw)
                    if row["path"] == rel and isinstance(row["session_id"], str):
                        found.append((row["session_id"], float(row["ts"]) / 1000, row.get("blob")))
                except (ValueError, KeyError, TypeError):
                    continue
    return found


def writer(checkout: Path, rel: str) -> tuple[str, float] | None:
    """(session id, write time) of the session that last wrote rel, or None when nothing names a write of it.
    A journal record whose blob is the file's bytes wins. Otherwise the newest journal record or Prime tool call that writes rel at or before
    the file's mtime does. A tool call that only names the path counts for nothing: on 12-01 a pi-host job's edit of apps/chat/server/app.ts
    was told to the AI harness chat 01a1164b, whose 11-13 agent_message had named the file, the newest Prime call that did.
    A transcript is <session id>.jsonl under TRANSCRIPTS/sessions or session-artifacts, and only one written since the file was can hold the call.
    A "commit <sha>" path is looked up by its sha and the commit's time."""
    needle = rel.split(" ", 1)[1] if rel.startswith("commit ") else rel
    try:
        mtime = float(git(checkout, "log", "-1", "--format=%ct", needle)) if rel.startswith("commit ") else os.lstat(checkout / rel).st_mtime
    except (OSError, RuntimeError, ValueError):
        mtime = time.time()
    best: dict = {}

    def consider(session: str, at: float, exact: bool) -> None:
        if (exact or at <= mtime + 2) and (exact, at) > best.get("key", (False, 0)):
            best.update(key=(exact, at), session=session)

    if not rel.startswith("commit "):
        try:
            disk = disk_state(checkout, rel)
        except RuntimeError:
            disk = None
        for session, at, blob in journal_writes(checkout, rel, mtime):
            consider(session, at, bool(disk and blob and blob == disk[1]))
    for top in ("sessions", "session-artifacts"):
        for folder, _dirs, files in os.walk(TRANSCRIPTS / top):
            for name in files:
                if not name.endswith(".jsonl") or not SESSION_ID.fullmatch(name[:-6]):
                    continue
                try:
                    if os.stat(os.path.join(folder, name)).st_mtime < mtime:
                        continue
                    data = Path(folder, name).read_bytes()
                except OSError:
                    continue
                if needle.encode() not in data:
                    continue
                for raw in data.splitlines():
                    if needle.encode() not in raw:
                        continue
                    try:
                        row = json.loads(raw)
                        at = datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00")).timestamp()
                        calls = [c for c in row["message"]["content"] if c.get("type") in ("toolCall", "tool_use")]
                    except (ValueError, KeyError, TypeError, AttributeError):
                        continue
                    for call in calls:
                        args = json.dumps(call.get("arguments", call.get("input")))
                        if needle in args and (call.get("name") == "edit" or WRITES.search(args)):
                            consider(name[:-6], at, False)
    return (best["session"], best["key"][1]) if best else None


def run() -> dict:
    config = load_config()
    SHARE.mkdir(parents=True, exist_ok=True)
    report = {"at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "host": config["host"]}
    with open(SHARE / "run.lock", "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            report["skipped"] = "another run holds run.lock"
            return report
        steps = [("journal", lambda: mark_journal(config["checkout"])),
                 ("index", lambda: heal_index(config["checkout"])),
                 ("peer", lambda: link_checkout(config["checkout"])),
                 ("code", lambda: pull_checkout(config["checkout"], config.get("checkoutRepo"))),
                 ("pending", lambda: retry_pending(config["checkout"], config["host"])),
                 ("runtime", lambda: follow_runtime(config["checkout"], HOME, config["agentDir"], config.get("runtimeInstaller"))),
                 ("links", lambda: link_manifest(config["checkout"], HOME, config["agentDir"])),
                 ("bundle", lambda: build_bundle(config["checkout"], config["agentDir"])),
                 ("settings", lambda: apply_settings(config["checkout"], config["agentDir"])),
                 ("modes", lambda: push_modes(config["checkout"])),
                 ("state", lambda: sync_state(config))]
        blocking: list[str] = []
        for name, step in steps:
            try:
                report[name] = step()
            except Alert as reason:
                report[name] = f"alert: {reason}"
            except Skip as reason:
                report[name] = f"skipped: {reason}"
                blocking += reason.paths if name == "code" else []
            except Exception as error:
                report[name] = f"error: {type(error).__name__}: {error}"
        try:
            watch_block(report, config, blocking)
        except Exception as error:
            report["watch"] = f"error: {type(error).__name__}: {error}"
    try:
        before = json.loads((SHARE / "status.json").read_text())
    except (OSError, ValueError):
        before = {}
    again = str(report.get("links")).startswith("skipped: ") and report.get("links") == before.get("links")
    write_atomic(SHARE / "status.json", (json.dumps(report, indent=2) + "\n").encode(), 0o644)
    if any(report.get(key) for key in ("journal", "peer", "index", "pending", "runtime", "links", "settings", "modes", "state", "watch") if not (key == "links" and again)) or str(report.get("code")).startswith(("pulled", "rebased", "skipped", "alert")) \
            or str(report.get("bundle")).startswith("built") or "error" in json.dumps(report):
        with open(SHARE / "sync.log", "a") as log:
            log.write(json.dumps(report) + "\n")
    return report


if __name__ == "__main__":
    result = run()
    print(json.dumps(result, indent=2))
    sys.exit(1 if any(isinstance(value, str) and value.startswith(("error:", "alert:")) for value in result.values()) else 0)
