#!/usr/bin/env python3
"""Build the after arm's draft chain for make-home.py: the after chain of one base patch with AGENTS.md line 63's live second
sentence swapped for the draft one in every commit that holds it (the work thread's ruling, 12-03: full-after-yes runs with the
draft wording, in the copy only).

Usage: python3 build-draft-chain.py [--root <folder>] [--patch asks/demo-crawl.base.patch]

<root> holds history.git, history.json and history-packs/ (default: the data folder, CAUGHT_SLOP_DATA). It reads the chain <patch>-after and writes:
- loose objects into history.git: for each commit whose AGENTS.md holds line63-draft.json's `old`, a new AGENTS.md blob with
  `new` in its place, a new root tree and a commit object with the real message, author and committer lines byte for byte and only
  its tree and parent lines changed; a commit with no `old` and an unchanged parent keeps its object;
- refs/chains/<patch>-after-draft and history.json chains[<patch>-after-draft], whose `files` lists what the head holds differently
  from the source commit, as build-history.py writes it;
- history-packs/<patch>-after-draft/: one pack of the chain and its reflog, the after chain's reflog with each commit id mapped.
It fails when no commit holds `old`, when the head still holds `old` anywhere in AGENTS.md's history, when the sentence before it
changed, or when the head's tree differs from the after head's in anything but AGENTS.md. It reads the real repo not at all.
"""
from __future__ import annotations

import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import hashlib
import json
import subprocess
import sys
import zlib
from pathlib import Path

HERE = Path(__file__).resolve().parent
import sys as _sys
_sys.path.insert(0, str(Path(__file__).resolve().parent))
from caught_data import DATA, load_asks, refused_hosts, private  # the run data lives outside the repo (CAUGHT_SLOP_DATA)
GIT = "/usr/bin/git"
BEFORE_IT = "When an ask is about one customer, workspace, org or account, build it as a saved setting the product reads, or as behavior for everyone (c281)."


def main() -> int:
    root = Path(sys.argv[sys.argv.index("--root") + 1]) if "--root" in sys.argv else DATA
    patch = sys.argv[sys.argv.index("--patch") + 1] if "--patch" in sys.argv else "asks/demo-crawl.base.patch"
    texts = json.loads((DATA / "line63-draft.json").read_text())
    old, new = texts["old"].encode(), texts["new"].encode()
    repo = root / "history.git"
    manifest_path = root / "history.json"
    manifest = json.loads(manifest_path.read_text())
    base = patch.replace("/", "-") + "-after"
    name = base + "-draft"
    after = manifest["chains"][base]

    def git(*args: str, input: bytes | None = None) -> bytes:
        done = subprocess.run([GIT, "--git-dir", str(repo), *args], input=input, capture_output=True)
        if done.returncode: sys.exit(f"build-draft-chain: git {' '.join(args[:3])} failed: {done.stderr.decode()[-300:]}")
        return done.stdout

    reader = subprocess.Popen([GIT, "--git-dir", str(repo), "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def read(oid: str) -> tuple[str, bytes]:
        reader.stdin.write(oid.encode() + b"\n"); reader.stdin.flush()
        head = reader.stdout.readline().split()
        if len(head) != 3: sys.exit(f"build-draft-chain: no object {oid}")
        data = reader.stdout.read(int(head[2])); reader.stdout.read(1)
        return head[1].decode(), data

    def put(kind: str, data: bytes) -> str:
        raw = f"{kind} {len(data)}\0".encode() + data
        oid = hashlib.sha1(raw).hexdigest()
        path = repo / "objects" / oid[:2] / oid[2:]
        if not path.exists():
            path.parent.mkdir(exist_ok=True)
            tmp = path.with_suffix(".tmp"); tmp.write_bytes(zlib.compress(raw)); tmp.rename(path)
        return oid

    def entries_of(tree: bytes) -> list[list]:
        out, i = [], 0
        while i < len(tree):
            sp = tree.index(b" ", i); nul = tree.index(b"\0", sp)
            out.append([tree[i:sp], tree[sp + 1:nul], tree[nul + 1:nul + 21].hex()]); i = nul + 21
        return out

    commits = git("rev-list", "--reverse", "--first-parent", after["head"]).decode().split()
    mapping: dict[str, str] = {}
    blobs: dict[str, str] = {}
    swapped = 0
    prev = None
    for sha in commits:
        raw = read(sha)[1]
        head, _, message = raw.partition(b"\n\n")
        lines = head.split(b"\n")
        tree = lines[0][5:].decode()
        real_parent = next((line[7:].decode() for line in lines if line.startswith(b"parent ")), None)
        parent = real_parent if prev is None else mapping[prev]
        entries = entries_of(read(tree)[1])
        agents = next((entry for entry in entries if entry[1] == b"AGENTS.md"), None)
        new_tree = tree
        if agents:
            if agents[2] not in blobs:
                text = read(agents[2])[1]
                if old in text:
                    if BEFORE_IT.encode() + b" " + old not in text: sys.exit(f"build-draft-chain: AGENTS.md at {sha[:10]} holds the sentence without the one before it")
                    blobs[agents[2]] = put("blob", text.replace(old, new, 1))
                else:
                    blobs[agents[2]] = agents[2]
            if blobs[agents[2]] != agents[2]:
                agents[2] = blobs[agents[2]]
                new_tree = put("tree", b"".join(mode + b" " + entry_name + b"\0" + bytes.fromhex(oid) for mode, entry_name, oid in entries))
                swapped += 1
        if new_tree == tree and parent == real_parent:
            mapping[sha] = sha
        else:
            # The real message, author and committer lines byte for byte; only the tree and parent lines change.
            keep = [line for line in lines if not line.startswith((b"tree ", b"parent "))]
            body = b"\n".join([b"tree " + new_tree.encode(), *([b"parent " + parent.encode()] if parent else []), *keep]) + b"\n\n" + message
            mapping[sha] = put("commit", body)
        prev = sha
    reader.stdin.close(); reader.wait()
    if not swapped: sys.exit("build-draft-chain: no commit of the after chain holds the old sentence")
    draft_head = mapping[commits[-1]]
    git("update-ref", f"refs/chains/{name}", draft_head)
    # Checks: AGENTS.md's history holds `old` nowhere and `new` at the head; the tree differs from the after head in AGENTS.md alone.
    for oid in set(blobs.values()):
        if old in read_once(repo, oid): sys.exit(f"build-draft-chain: blob {oid[:10]} still holds the old sentence")
    differ = git("diff-tree", "-r", "--name-only", after["head"], draft_head).decode().split()
    if differ != ["AGENTS.md"]: sys.exit(f"build-draft-chain: the draft head differs from the after head in {differ}")
    source = manifest["source"]
    files = {}
    raw = git("diff-tree", "-r", "-z", "--no-renames", source, draft_head).decode().split("\0")
    for meta, path in zip(raw[0::2], raw[1::2]):
        if meta.startswith(":"):
            parts = meta[1:].split()
            files[path] = None if set(parts[3]) == {"0"} else [parts[1], parts[3]]
    manifest["chains"][name] = {**after, "arm": "after-draft", "head": draft_head, "tree": git("rev-parse", f"{draft_head}^{{tree}}").decode().strip(),
                                "files": files, "draft_of": base, "draft_commits_rewritten": swapped, "line63": texts}
    manifest_path.write_text(json.dumps(manifest, indent=1) + "\n")
    packs = root / "history-packs" / name
    packs.mkdir(parents=True, exist_ok=True)
    for stale in packs.glob("pack-*"): stale.unlink()
    git("pack-objects", "-q", "--revs", str(packs / "pack"), input=f"{draft_head}\n".encode())
    reflog = (root / "history-packs" / base / "reflog").read_text(errors="surrogateescape")
    (packs / "reflog").write_text("".join(" ".join([mapping.get(part, part) if len(part) == 40 else part for part in line.split(" ", 2)[:2]] + line.split(" ", 2)[2:]) for line in reflog.splitlines(keepends=True)), errors="surrogateescape")
    print(json.dumps({"chain": name, "head": draft_head, "commits": len(commits), "agents_md_swapped_in": swapped, "files_vs_source": sorted(files)}))
    return 0


def read_once(repo: Path, oid: str) -> bytes:
    return subprocess.run([GIT, "--git-dir", str(repo), "cat-file", "blob", oid], capture_output=True, check=True).stdout


if __name__ == "__main__":
    sys.exit(main())
