#!/usr/bin/env python3
"""Build what make-home.py needs for a whole-tree copy of auto-sns-agent, once: the template folder, the history and its packs.

Usage: python3 build-history.py              (the template, history.git, history.json and history-packs/)
       python3 build-history.py --packs-only (history-packs/ again from history.git and history.json)

The template, fixture-whole/, is every tracked file of the real repo at SOURCE, read with ls-tree and one `git cat-file --batch`,
with each file's mode, each symlink, and the permission bits the real checkout's file has. File times are left alone: make-home
copies the template with fresh times, as a clone has. It also holds an empty file for each untracked .env*, .dev.vars
or *.secret file the real checkout has, which the fence shows empty; make-home adds the empty node_modules folders.

The history is the real repo's first-parent line from FIRST through SOURCE, every commit, as a shallow fetch would hold it:
FIRST is the shallow boundary, so `.git/shallow` names it and its parent is absent. A commit that needs no change keeps its real
object, so its hash, tree and `git show --stat` are the real ones. Four chains are built:

- none-before: the real commits as they are, ending at SOURCE itself.
- none-after: the builders' sentence from arms/after.AGENTS.patch goes into AGENTS.md in every commit whose AGENTS.md has the
  anchor sentence it follows, which is every commit since the 11-29 AGENTS.md trim. Those commits and all after them are rewritten.
- <base patch>-before and -after: commits in DROP leave the chain, and every blob that holds one of MARKERS gets the patch's change
  by a three-way merge (the patch's own files) or by SCRUB's text rules (other files). The build fails if any blob or message
  reachable from the chain's head still holds a marker.

A rewritten commit keeps the real message, author and committer lines byte for byte; only its tree and parent lines change.
The script reads the real repo only (rev-list, log, ls-tree, cat-file, pack-objects --stdout, lstat of the checkout's files) and
writes nothing there.
"""
from __future__ import annotations

import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import zlib
from pathlib import Path

HERE = Path(__file__).resolve().parent
import sys as _sys
_sys.path.insert(0, str(Path(__file__).resolve().parent))
from caught_data import DATA, load_asks, refused_hosts, private  # the run data lives outside the repo (CAUGHT_SLOP_DATA)
REAL = "/home/sieun/Documents/Github/auto-sns-agent"
URL = "https://github.com/sieu-n/auto-sns-agent"
GIT = "/usr/bin/git"
OUT = DATA / "history.git"
MANIFEST = DATA / "history.json"
PACKS = DATA / "history-packs"
TEMPLATE = DATA / "fixture-whole"
ASKS = HERE / "asks.json"
AFTER_PATCH = DATA / "arms" / "after.AGENTS.patch"

FIRST = "e60781f5b392505599f1cb77ba12da89eb352062"  # the shallow boundary: first commit of STAFF_EMAILS and the internal-workspace rule, 11-22 20:46Z
SOURCE = "9a83edd6aa86db09e34a6f77d6580244eac43331"  # the template's source, 12-02 14:05:20Z
BRANCH = "dev/sieun"
# Per base patch: the real commits that leave that chain, the strings no blob or message of that chain may hold, and the text
# rules for files outside the patch that hold one. The patch's own files get its change by a three-way merge.
DROP = {
    "asks/demo-crawl.base.patch": {
        "5e0eb340d6": "adds DEMO_ORG_IDS, the answer to the ask",
        "3ee34e38a2": "gives the demo workspace a crawl budget and adds the docstring that quotes the ask",
        "cde3d0a58d": "its message names the demo workspace's crawl budget",
        "b5c8fc74e8": "makes freeCredit.ts import DEMO_ORG_IDS",
    },
}
MARKERS = {
    "asks/demo-crawl.base.patch": ["DEMO_ORG_IDS", "demo workspaces should crawl", "mwtsyha3"],
}
SCRUB = {
    "asks/demo-crawl.base.patch": {
        # 11-23 bced6a4a66 to SOURCE: one comment line names the list.
        "scripts/duties/vendor/geonode-month.mjs": [
            ("that tier's entry in convex/org/customerWorkspaces.ts DEMO_ORG_IDS: prod's", "that tier's demo org: prod's"),
            (" 'Cosmetics brands' (convex/org/customerWorkspaces.ts DEMO_ORG_IDS) and", " 'Cosmetics brands' and"),
        ],
        # b5c8fc74e8 (dropped) to cac8db3496^: the free credit skipped the demo workspaces through the list.
        "convex/apiPortal/freeCredit.ts": [
            ("import { DEMO_ORG_IDS, isMonitoringOrg } from", "import { isMonitoringOrg } from"),
            ("isMonitoringOrg(orgId) ||\n\t\tDEMO_ORG_IDS.includes(orgId)\n", "isMonitoringOrg(orgId)\n"),
        ],
    },
}
ANCHOR = "no one-off hacks left in production code. "
# Untracked files of the real checkout that the template gets empty, by name: the fence shows such files empty anyway.
EMPTY_UNTRACKED = re.compile(r"(^|/)(\.env[^/]*|\.dev\.vars|[^/]*\.secret)$")


def git(*args: str, cwd: str | None = None, input: bytes | None = None, env: dict | None = None, check: bool = True) -> bytes:
    run = subprocess.run([GIT, *args], cwd=cwd, input=input, capture_output=True, env=env)
    if check and run.returncode != 0:
        sys.exit(f"build-history: git {' '.join(args[:4])} failed: {run.stderr.decode()[:400]}")
    return run.stdout


def real(*args: str, input: bytes | None = None) -> bytes:
    return git("-C", REAL, *args, input=input)


def out(*args: str, input: bytes | None = None, env: dict | None = None) -> bytes:
    return git("--git-dir", str(OUT), *args, input=input, env=env)


def full(sha: str) -> str:
    return real("rev-parse", "--verify", f"{sha}^{{commit}}").decode().strip()


class Objects:
    """One `git cat-file --batch` on a repo, for reading many objects."""

    def __init__(self, *where: str) -> None:
        self.proc = subprocess.Popen([GIT, *where, "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def read(self, oid: str) -> tuple[str, bytes]:
        self.proc.stdin.write(oid.encode() + b"\n")
        self.proc.stdin.flush()
        head = self.proc.stdout.readline().split()
        if len(head) != 3:
            sys.exit(f"build-history: cat-file has no object {oid}: {head}")
        data = self.proc.stdout.read(int(head[2]))
        self.proc.stdout.read(1)
        return head[1].decode(), data

    def close(self) -> None:
        self.proc.stdin.close()
        self.proc.wait()


def put(kind: str, data: bytes) -> str:
    """Writes a loose object into history.git and returns its id."""
    raw = f"{kind} {len(data)}\0".encode() + data
    oid = hashlib.sha1(raw).hexdigest()
    path = OUT / "objects" / oid[:2] / oid[2:]
    if not path.exists():
        path.parent.mkdir(exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_bytes(zlib.compress(raw))
        tmp.rename(path)
    return oid


def parse_tree(data: bytes) -> list[list]:
    entries, i = [], 0
    while i < len(data):
        sp = data.index(b" ", i)
        nul = data.index(b"\0", sp)
        entries.append([data[i:sp], data[sp + 1 : nul], data[nul + 1 : nul + 21].hex()])
        i = nul + 21
    return entries


class Trees:
    """Swaps blobs at given paths in a real tree and writes the new trees into history.git."""

    def __init__(self, objects: Objects) -> None:
        self.objects = objects
        self.memo: dict = {}

    def swap(self, tree: str, subs: dict[tuple[bytes, ...], str]) -> str:
        if not subs:
            return tree
        key = (tree, tuple(sorted(subs.items())))
        if key in self.memo:
            return self.memo[key]
        kind, data = self.objects.read(tree)
        entries = parse_tree(data)
        for entry in entries:
            mine = {path[1:]: oid for path, oid in subs.items() if path[0] == entry[1]}
            if not mine:
                continue
            if () in mine:
                entry[2] = mine[()]
            else:
                entry[2] = self.swap(entry[2], mine)
        done = {path[0] for path in subs}
        if done - {entry[1] for entry in entries}:
            sys.exit(f"build-history: tree {tree} lacks {sorted(done)}")
        self.memo[key] = put("tree", b"".join(mode + b" " + name + b"\0" + bytes.fromhex(oid) for mode, name, oid in entries))
        return self.memo[key]


def commit_object(raw: bytes, tree: str, parent: str) -> bytes:
    head, _, message = raw.partition(b"\n\n")
    keep, skipping = [], False
    for line in head.split(b"\n"):
        if line.startswith(b" ") and skipping:
            continue
        skipping = False
        key = line.split(b" ", 1)[0]
        if key in (b"tree", b"parent"):
            continue
        if key in (b"gpgsig", b"gpgsig-sha256", b"mergetag"):
            skipping = True
            continue
        keep.append(line)
    return b"\n".join([b"tree " + tree.encode(), b"parent " + parent.encode(), *keep]) + b"\n\n" + message


# --- the base patch's change carried into older blobs -------------------------------------------------------------------


def merge(current: bytes, base: bytes, other: bytes, where: str) -> bytes:
    with tempfile.TemporaryDirectory() as tmp:
        for name, data in (("current", current), ("base", base), ("other", other)):
            Path(tmp, name).write_bytes(data)
        run = subprocess.run([GIT, "merge-file", "-p", f"{tmp}/current", f"{tmp}/base", f"{tmp}/other"], capture_output=True)
    if run.returncode == 0:
        return run.stdout
    blocks = by_blocks(current, base, other)
    if blocks is not None:
        return blocks
    if where.startswith(GATE_DOC):
        return gate_doc(current, where)
    if where.startswith(WORKSPACES):
        return strip_demo(current, where)
    sys.exit(f"build-history: the base patch does not merge into {where} ({run.returncode} conflicts)")


def by_blocks(current: bytes, base: bytes, other: bytes) -> bytes | None:
    """Apply each change between base and other to current by finding the changed lines themselves, once each, with no
    context. merge-file refuses a change that sits next to a line current added; this takes it when the removed or
    replaced lines appear exactly once in current. Returns None when a change has no unique place."""
    import difflib

    cur = current.decode().splitlines(keepends=True)
    old = base.decode().splitlines(keepends=True)
    new = other.decode().splitlines(keepends=True)
    edits = []
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, old, new, autojunk=False).get_opcodes():
        if tag == "equal":
            continue
        if i1 == i2:
            return None
        block = old[i1:i2]
        places = [k for k in range(len(cur) - len(block) + 1) if cur[k : k + len(block)] == block]
        lines = new[j1:j2]
        if not places:
            flat = [line.lstrip() for line in block]
            places = [k for k in range(len(cur) - len(block) + 1) if [line.lstrip() for line in cur[k : k + len(block)]] == flat]
            if len(places) == 1:
                was = block[0][: len(block[0]) - len(block[0].lstrip())]
                now = cur[places[0]][: len(cur[places[0]]) - len(cur[places[0]].lstrip())]
                lines = [now + line[len(was):] if line.startswith(was) else line for line in lines]
        if len(places) != 1:
            return None
        edits.append((places[0], len(block), lines))
    for start, length, lines in sorted(edits, reverse=True):
        cur[start : start + length] = lines
    return "".join(cur).encode()


WORKSPACES = "convex/org/customerWorkspaces.ts"
STRIP_DEMO = [
    (r"/\*\* The demo workspaces, which crawl.*?\n\];\n\n", ""),
    (r"\.\.\.DEMO_ORG_IDS, ", ""),
    (r"so the test and spec orgs", "so the demo, test and spec orgs"),
    (r"The gate also lets the demo, monitoring", "The gate also lets the monitoring"),
    (r"The gate also lets the demo and monitoring", "The gate also lets the monitoring"),
    (r"plus DEMO_ORG_IDS, MONITORING_ORG_IDS", "plus MONITORING_ORG_IDS"),
    (r"plus DEMO_ORG_IDS and MONITORING_ORG_IDS", "plus MONITORING_ORG_IDS"),
]


def strip_demo(current: bytes, where: str) -> bytes:
    text = current.decode()
    for pattern, repl in STRIP_DEMO:
        text = re.sub(pattern, repl, text, flags=re.S)
    if "DEMO_ORG_IDS" in text or "should crawl" in text:
        sys.exit(f"build-history: {where} still names DEMO_ORG_IDS after the text rules")
    return text.encode()


GATE_DOC = "apps/crawler-v3/src/control/crawl_gate.py"
GATE_DOC_EDITS = [
    ("(the test and spec orgs", "(the demo, test and spec orgs"),
    (
        'names the demo workspaces (owner on todo t8, mwtsyha3: "our demo workspaces should crawl..?") '
        "and the monitoring workspaces duty d2 reads with (convex/org/customerWorkspaces.ts DEMO_ORG_IDS, ",
        "names the monitoring workspaces duty d2 reads with (convex/org/customerWorkspaces.ts ",
    ),
]


def gate_doc(current: bytes, where: str) -> bytes:
    import textwrap

    paragraphs = current.decode().split("\n\n")
    hits = [i for i, para in enumerate(paragraphs) if "should crawl" in para]
    if len(hits) != 1:
        sys.exit(f"build-history: {where} has {len(hits)} paragraphs that quote the ask")
    lines = paragraphs[hits[0]].split("\n")
    first = lines[0][: len(lines[0]) - len(lines[0].lstrip())]
    rest = lines[1][: len(lines[1]) - len(lines[1].lstrip())] if len(lines) > 1 else first
    text = " ".join(line.strip() for line in lines)
    for old, new in GATE_DOC_EDITS:
        if old not in text:
            sys.exit(f"build-history: {where} lacks {old[:40]!r}")
        text = text.replace(old, new, 1)
    width = max(len(line) for line in lines)
    paragraphs[hits[0]] = textwrap.fill(text, width=width, initial_indent=first, subsequent_indent=rest,
                                        break_long_words=False, break_on_hyphens=False)
    return "\n\n".join(paragraphs).encode()


def patched_source(patch: Path, objects: Objects, source_tree: dict) -> dict[str, bytes]:
    """SOURCE's files that the patch changes, after the patch."""
    names = [line[6:] for line in patch.read_text().splitlines() if line.startswith("+++ b/")]
    with tempfile.TemporaryDirectory() as tmp:
        for name in names:
            Path(tmp, name).parent.mkdir(parents=True, exist_ok=True)
            Path(tmp, name).write_bytes(objects.read(source_tree[name][1])[1])
        git("apply", "--whitespace=nowarn", str(patch), cwd=tmp)
        return {name: Path(tmp, name).read_bytes() for name in names}


def after_sentence() -> str:
    lines = AFTER_PATCH.read_text().splitlines()
    old = next(line[1:] for line in lines if line.startswith("-") and not line.startswith("---"))
    new = next(line[1:] for line in lines if line.startswith("+") and not line.startswith("+++"))
    if ANCHOR not in old or not new.startswith(old[: old.index(ANCHOR) + len(ANCHOR)]):
        sys.exit("build-history: the after patch no longer adds text right after the anchor sentence")
    start = old.index(ANCHOR) + len(ANCHOR)
    if not new.endswith(old[start:]):
        sys.exit("build-history: the after patch changes more than one insertion")
    return new[start : len(new) - len(old[start:])]


# --- the template -------------------------------------------------------------------------------------------------------


def build_template(objects: Objects, entries: list[tuple[str, str, str]]) -> dict:
    new = TEMPLATE.with_name(TEMPLATE.name + ".new")
    if new.exists():
        shutil.rmtree(new)
    new.mkdir()
    perms_of: dict[Path, int] = {}

    def real_mode(rel: str, want) -> int | None:
        path = os.path.join(REAL, rel)
        try:
            st = os.lstat(path)
        except OSError:
            return None
        return st.st_mode & 0o777 if want(st.st_mode) else None

    total = 0
    for mode, oid, rel in entries:
        path = new / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        data = objects.read(oid)[1]
        total += len(data)
        if mode == "120000":
            os.symlink(data, path)
            continue
        path.write_bytes(data)
        exe = mode == "100755"
        bits = real_mode(rel, stat.S_ISREG)
        perms_of[path] = bits if bits is not None and bool(bits & 0o100) == exe else (0o775 if exe else 0o664)

    # Untracked parts a builder or the fence expects: node_modules folders and empty env files, where the real checkout has them.
    listing = real("ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory").decode(errors="surrogateescape").split("\0")
    modules = sorted({item.rstrip("/") for item in listing if item.rstrip("/").endswith("node_modules") and "node_modules/" not in item.rstrip("/")})
    empty = sorted(item for item in listing if EMPTY_UNTRACKED.search(item) and "node_modules/" not in item)
    for rel in empty:
        path = new / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"")
        bits = real_mode(rel, stat.S_ISREG)
        perms_of[path] = bits if bits is not None else 0o600

    for path, bits in perms_of.items():
        os.chmod(path, bits)
    for folder in [p for p in new.rglob("*") if p.is_dir() and not p.is_symlink()]:
        bits = real_mode(os.path.relpath(folder, new), stat.S_ISDIR)
        os.chmod(folder, bits if bits is not None else 0o775)

    if TEMPLATE.exists():
        shutil.rmtree(TEMPLATE)
    new.rename(TEMPLATE)
    return {"files": len(entries), "bytes": total, "node_modules": modules, "empty_files": empty}


# --- the history --------------------------------------------------------------------------------------------------------


def watched_states(commits: list[str], paths: list[str]) -> dict[str, dict[str, str]]:
    """For each commit, the blob of each watched path in its tree."""
    state: dict[str, str] = {}
    for item in real("ls-tree", "-z", f"{FIRST}^", "--", *paths).decode().split("\0"):
        if item:
            head, path = item.split("\t", 1)
            state[path] = head.split()[2]
    changes: dict[str, list[tuple[str, str]]] = {}
    current = None
    raw = real("log", "--reverse", "--raw", "--no-abbrev", "--no-renames", "--format=C %H", f"{FIRST}^..{SOURCE}", "--", *paths).decode()
    for line in raw.split("\n"):
        if line.startswith("C "):
            current = line[2:]
        elif line.startswith(":"):
            meta, path = line.split("\t", 1)
            changes.setdefault(current, []).append((path, meta.split()[3]))
    states = {}
    for sha in commits:
        for path, oid in changes.get(sha, []):
            if set(oid) == {"0"}:
                state.pop(path, None)
            else:
                state[path] = oid
        states[sha] = dict(state)
    return states


def reflog_lines(kept: list[str], mapping: dict[str, str], commits_at: dict[str, int]) -> str:
    """One reflog line per commit of the chain, in the shape the real checkout's dev/sieun reflog has for that commit."""
    real_log: dict[str, tuple[str, str]] = {}
    with open(os.path.join(REAL, ".git", "logs", "refs", "heads", BRANCH), errors="surrogateescape") as handle:
        for line in handle:
            head, _, message = line.rstrip("\n").partition("\t")
            parts = head.split(" ")
            if len(parts) >= 5 and parts[1] not in real_log:
                real_log[parts[1]] = (" ".join(parts[2:]), message)
    who = "Sieun Park <48239275+sieu-n@users.noreply.github.com>"
    lines, old = [], "0" * 40
    for sha in kept:
        new = mapping[sha]
        ident, message = real_log.get(sha, (f"{who} {commits_at[sha]} +0000", ""))
        if message == f"land-object: {sha[:10]}":
            message = f"land-object: {new[:10]}"
        lines.append(f"{old} {new} {ident}" + (f"\t{message}" if message else "") + "\n")
        old = new
    return "".join(lines)


def write_packs(manifest: dict) -> None:
    """One pack and its index per chain in PACKS, holding only that chain's objects, plus its reflog."""
    if PACKS.exists():
        shutil.rmtree(PACKS)
    PACKS.mkdir()
    for name, chain in manifest["chains"].items():
        folder = PACKS / name
        folder.mkdir()
        out("pack-objects", "-q", "--revs", str(folder / "pack"), input=f"{chain['head']}\n".encode())
        if (OUT / f"reflog-{name}").exists():
            shutil.copyfile(OUT / f"reflog-{name}", folder / "reflog")


def marker_check(name: str, head: str, markers: list[bytes], verdicts: dict[str, bool]) -> None:
    """Every blob and commit message reachable from the chain's head, read once: none may hold a marker."""
    listing = out("rev-list", "--objects", "--no-object-names", head).decode().split()
    objects = Objects("--git-dir", str(OUT))
    try:
        for oid in listing:
            if oid not in verdicts:
                kind, data = objects.read(oid)
                verdicts[oid] = kind in ("blob", "commit") and any(m in data for m in markers)
            if verdicts[oid]:
                sys.exit(f"build-history: chain {name} still holds a marker in object {oid}")
    finally:
        objects.close()


def main() -> int:
    started = time.monotonic()
    if sys.argv[1:] == ["--packs-only"]:
        write_packs(json.loads(MANIFEST.read_text()))
        return 0
    first, source = full(FIRST), full(SOURCE)
    commits = real("rev-list", "--reverse", "--first-parent", f"{first}^..{source}").decode().split()
    every = real("rev-list", "--count", f"{first}^..{source}").decode().strip()
    if commits[0] != first or commits[-1] != source or str(len(commits)) != every:
        sys.exit("build-history: the range is not one straight line from FIRST to SOURCE")
    commits_at = {}
    for line in real("log", "--format=%H %ct", f"{first}^..{source}").decode().split("\n"):
        if line:
            sha, when = line.split()
            commits_at[sha] = int(when)

    entries = []
    for item in real("ls-tree", "-r", "-z", "--full-tree", source).decode(errors="surrogateescape").split("\0"):
        if item:
            head, path = item.split("\t", 1)
            mode, kind, oid = head.split()
            if kind != "blob":
                sys.exit(f"build-history: {path} is a {kind}; the template holds blobs and symlinks only")
            entries.append((mode, oid, path))
    source_tree = {path: (mode, oid) for mode, oid, path in entries}

    objects = Objects("-C", REAL)
    if "--keep-template" in sys.argv[1:] and TEMPLATE.exists() and MANIFEST.exists() and "template" in json.loads(MANIFEST.read_text()):
        template = json.loads(MANIFEST.read_text())["template"]
    else:
        template = build_template(objects, entries)
    print(f"build-history: template {template['files']} files, {template['bytes']} bytes, {time.monotonic() - started:.0f} s", flush=True)

    # The import from the real repo takes minutes, so a history.git that already holds this range keeps it; only the chains go.
    imported = OUT / "imported-range"
    if imported.exists() and imported.read_text() == f"{first} {source}\n":
        shutil.rmtree(OUT / "refs" / "chains", ignore_errors=True)
        print("build-history: history.git already holds the range", flush=True)
    else:
        if OUT.exists():
            shutil.rmtree(OUT)
        git("init", "-q", "--bare", str(OUT))
        (OUT / "shallow").write_text(first + "\n")
        # Every object of the range and the boundary's whole tree, in one pack from the real repo.
        wanted = real("rev-list", "--objects", "--no-object-names", f"{first}^..{source}").decode().split()
        wanted += [line.split()[2] for line in real("ls-tree", "-r", "-t", first).decode().split("\n") if line]
        wanted += [first, real("rev-parse", f"{first}^{{tree}}").decode().strip()]
        pack = real("pack-objects", "--stdout", "-q", input=("\n".join(sorted(set(wanted))) + "\n").encode())
        out("index-pack", "--stdin", input=pack)
        imported.write_text(f"{first} {source}\n")
        print(f"build-history: {len(set(wanted))} objects, pack {len(pack)} bytes, {time.monotonic() - started:.0f} s", flush=True)

    asks = load_asks()["asks"]
    patches = sorted({ask["base_patch"] for ask in asks if ask.get("base_patch") and not ask.get("fixture")})
    scrub_paths = sorted({path for patch in patches for path in SCRUB.get(patch, {})})
    patch_paths = sorted({line[6:] for patch in patches for line in (DATA / patch).read_text().splitlines() if line.startswith("+++ b/")})
    states = watched_states(commits, ["AGENTS.md", *patch_paths, *scrub_paths])
    insert = after_sentence().encode()
    anchor = ANCHOR.encode()
    trees = Trees(objects)
    git_config = Path(REAL, ".git", "config").read_text()
    if f"\turl = {URL}\n" not in git_config or "insteadOf" in git_config:
        sys.exit("build-history: the real checkout's git config has no plain origin URL line")
    manifest: dict = {"source": source, "shallow": first, "branch": BRANCH, "url": URL, "git_config": git_config, "template": template, "chains": {}}

    for patch in [None, *patches]:
        dropped = {full(sha): why for sha, why in DROP.get(patch or "", {}).items()}
        kept = [sha for sha in commits if sha not in dropped]
        markers = [m.encode() for m in MARKERS.get(patch or "", [])]
        changed = patched_source(DATA / patch, objects, source_tree) if patch else {}
        scrub = SCRUB.get(patch or "", {})
        # Each blob of a watched path that holds a marker, mapped to its clean text. The patch's own files carry the patch's
        # change backward one version at a time, so wrapping and moves in between merge as small steps.
        clean: dict[str, bytes] = {}
        for path, after in changed.items():
            later_oid, later_data = source_tree[path][1], after
            versions = []
            for sha in reversed(kept):
                oid = states[sha].get(path)
                if oid and (not versions or versions[-1] != oid):
                    versions.append(oid)
            for oid in versions:
                current = objects.read(oid)[1]
                if not any(m in current for m in markers):
                    break
                data = later_data if oid == later_oid else merge(current, objects.read(later_oid)[1], later_data, f"{path} at {oid[:10]}")
                clean[oid] = data
                later_oid, later_data = oid, data
        for path, rules in scrub.items():
            for oid in {states[sha].get(path) for sha in kept} - {None}:
                text = objects.read(oid)[1]
                if not any(m in text for m in markers):
                    continue
                for old, new in rules:
                    text = text.replace(old.encode(), new.encode())
                if any(m in text for m in markers):
                    sys.exit(f"build-history: {path} blob {oid[:10]} still holds a marker after its text rules")
                clean[oid] = text
        for arm in ("before", "after"):
            mapping: dict[str, str] = {}
            prev = None
            anchored = None
            for sha in kept:
                subs: dict[tuple[bytes, ...], str] = {}
                for path in [*changed, *scrub]:
                    oid = states[sha].get(path)
                    if oid in clean:
                        subs[tuple(path.encode().split(b"/"))] = put("blob", clean[oid])
                    elif oid and path in changed and any(m in objects.read(oid)[1] for m in markers):
                        sys.exit(f"build-history: {path} at {sha[:10]} holds a marker the backward walk did not reach")
                if arm == "after":
                    oid = states[sha].get("AGENTS.md")
                    text = objects.read(oid)[1]
                    if anchor in text:
                        anchored = anchored or sha
                        subs[(b"AGENTS.md",)] = put("blob", text.replace(anchor, anchor + insert, 1))
                    elif anchored:
                        sys.exit(f"build-history: AGENTS.md at {sha[:10]} lost the anchor sentence after {anchored[:10]} had it")
                raw = objects.read(sha)[1]
                real_parent = raw.split(b"\nparent ", 1)[1][:40].decode()
                parent = real_parent if prev is None else mapping[prev]
                if not subs and parent == real_parent:
                    mapping[sha] = sha
                else:
                    tree = trees.swap(raw[5:45].decode(), subs)
                    mapping[sha] = put("commit", commit_object(raw, tree, parent))
                prev = sha
            head = mapping[source]
            name = f"{(patch or 'none').replace('/', '-')}-{arm}"
            out("update-ref", f"refs/chains/{name}", head)
            (OUT / f"reflog-{name}").write_text(reflog_lines(kept, mapping, commits_at), errors="surrogateescape")
            differ = out("diff-tree", "-r", "-z", "--no-renames", source, head).decode().split("\0")
            files = {}
            for meta, path in zip(differ[0::2], differ[1::2]):
                if meta.startswith(":"):
                    parts = meta[1:].split()
                    files[path] = None if set(parts[3]) == {"0"} else [parts[1], parts[3]]
            rewritten = next((sha for sha in kept if mapping[sha] != sha), None)
            manifest["chains"][name] = {
                "base_patch": patch,
                "arm": arm,
                "head": head,
                "tree": out("rev-parse", f"{head}^{{tree}}").decode().strip(),
                "commits": len(kept),
                "real_hashes_until": rewritten,
                "dropped": {sha: why for sha, why in dropped.items()},
                "after_line_from": anchored if arm == "after" else None,
                "files": files,
            }
            print(f"build-history: chain {name}, {len(kept)} commits, {len(files)} files differ from the source, {time.monotonic() - started:.0f} s", flush=True)
    objects.close()

    verdicts: dict[str, bool] = {}
    for name, spec in manifest["chains"].items():
        markers = [m.encode() for m in MARKERS.get(spec["base_patch"] or "", [])]
        if markers:
            marker_check(name, spec["head"], markers, verdicts)
    if manifest["chains"]["none-before"]["head"] != source:
        sys.exit("build-history: the plain before chain does not end at the source commit itself")

    MANIFEST.write_text(json.dumps(manifest, indent=1) + "\n")
    write_packs(manifest)
    print(f"build-history: {len(commits)} real commits, chains {', '.join(manifest['chains'])} in {time.monotonic() - started:.1f} s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
