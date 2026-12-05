#!/usr/bin/env python3
"""p562 form B (12-03): a copy of the board skill, as the agent's ~/.prime/agent/skills/board resolves now, with candidate B's sentence
as its own paragraph right after the paragraph that starts "A brief for a job that builds or changes a screen in the app repo names
all four reading steps". The real skill and the runtime release are only read.
Use: python3 make-skill-copy.py <dest folder>   prints {"real": <resolved skill folder>, "copy": <dest>, ...} as JSON.
     python3 make-skill-copy.py <dest folder> --from <folder>   copies the skill named by the folder's name, as ~/.prime/agent/skills/<name>
     resolves now, lays every file of <folder> over it, and prints the link itself as the overlay's real path,
     which pi-host's fence resolves for each kernel (rerun.py --skill-copy, c283 12-05)."""
import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import hashlib, json, os, shutil, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
import sys as _sys
_sys.path.insert(0, str(Path(__file__).resolve().parent))
from caught_data import DATA, load_asks, refused_hosts, private  # the run data lives outside the repo (CAUGHT_SLOP_DATA)
sums = lambda root: {str(p.relative_to(root)): hashlib.sha1(p.read_bytes()).hexdigest() for p in sorted(root.rglob("*")) if p.is_file() and not p.is_symlink() and "__pycache__" not in p.parts}
dest = Path(sys.argv[1]).resolve()
if "--from" in sys.argv:
    source = Path(sys.argv[sys.argv.index("--from") + 1]).expanduser().resolve()
    link = Path(f"~/.prime/agent/skills/{source.name}").expanduser()
    real = link.resolve()
    if not (source / "SKILL.md").is_file() or not (real / "SKILL.md").is_file(): sys.exit(f"make-skill-copy: {source} or {real} has no SKILL.md")
    # The copy is this one skill's folder, and the overlay's real path is the link ~/.prime/agent/skills/<name> itself. pi-host's fence
    # resolves it when it builds each kernel's fence (fence.ts `overlaysOf`), at the moment it binds the runtime release that the skill
    # links name, so a job's kernel started after a prime-sync swap gets the copy over its own release (c283 sets, 12-05). The two forms
    # before failed: one release's folder fell behind at the next swap, and a copy of the whole skills folder left aside_browser unable to
    # import, because it reads packages/sieun-rules/src/platform-hosts.json two folders above its skill (10:30Z).
    if dest.exists(): sys.exit(f"make-skill-copy: {dest} exists")
    dest.parent.mkdir(parents=True, exist_ok=True)
    skill = dest
    shutil.copytree(real, skill, symlinks=True)
    for path in sorted(source.rglob("*")):
        if path.is_file() and "__pycache__" not in path.parts:
            (skill / path.relative_to(source)).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, skill / path.relative_to(source))
    a, b = sums(real), sums(skill)
    print(json.dumps({"name": source.name, "real": str(link), "link": str(link), "copy": str(dest), "skill_real": str(real), "source": str(source), "files": len(b),
                      "differ": sorted(k for k in set(a) | set(b) if a.get(k) != b.get(k)), "skill_md_sha1": b.get("SKILL.md")}, indent=1))
    sys.exit(0)
LINK = Path("~/.prime/agent/skills/board").expanduser()
spec = json.loads((DATA / "p562-candidates.json").read_text())["B"]
real = LINK.resolve()
if dest.exists(): sys.exit(f"make-skill-copy: {dest} exists")
dest.parent.mkdir(parents=True, exist_ok=True)
shutil.copytree(real, dest, symlinks=True)
jobs = dest / "references" / "jobs.md"
text = jobs.read_text()
paragraphs = text.split("\n\n")
at = [n for n, part in enumerate(paragraphs) if part.startswith(spec["after_paragraph_starting"])]
if len(at) != 1: sys.exit(f"make-skill-copy: the paragraph is found {len(at)} times")
paragraphs.insert(at[0] + 1, spec["sentence"])
jobs.write_text("\n\n".join(paragraphs))
a, b = sums(real), sums(dest)
print(json.dumps({"real": str(real), "link": str(LINK), "copy": str(dest), "files": len(b), "differ": sorted(k for k in set(a) | set(b) if a.get(k) != b.get(k)),
                  "grep_count": jobs.read_text().count("run the skill read that its UI reading list names yourself"), "added_chars": len(jobs.read_text()) - len(text)}, indent=1))
