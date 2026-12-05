#!/usr/bin/env python3
"""p562 form B (12-03): a copy of the board skill, as the agent's ~/.prime/agent/skills/board resolves now, with candidate B's sentence
as its own paragraph right after the paragraph that starts "A brief for a job that builds or changes a screen in the app repo names
all four reading steps". The real skill and the runtime release are only read.
Use: python3 make-skill-copy.py <dest folder>   prints {"real": <resolved skill folder>, "copy": <dest>, ...} as JSON.
     python3 make-skill-copy.py <dest folder> --from <folder>   copies the skill named by the folder's name, as ~/.prime/agent/skills/<name>
     resolves now, lays every file of <folder> over it, and puts it in a copy of the skills folder laid out as a runtime release, each
     entry a link into its .release folder (rerun.py --skill-copy, c283 12-05)."""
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
    # The copy is the whole skills folder, mounted over ~/.prime/agent/skills, laid out as a runtime release: each skill a full copy
    # under .release/skills/<name>, sieun-rules' src under .release/packages, and each entry a relative link into .release. aside_browser
    # and its box read packages/sieun-rules/src/platform-hosts.json two and three folders above their files' real paths, so the copy keeps
    # that layout (c283 sets, 12-05). Three forms before failed inside a test agent on release-e9396b7: links through runtime/current,
    # which its fence does not bind; plain full copies, which left that JSON behind; and the skill link as the overlay's real path,
    # whose link the fence then left out of the agent's ~/.prime/agent/skills.
    folder = link.parent
    if dest.exists(): sys.exit(f"make-skill-copy: {dest} exists")
    shown = dest / ".release"
    (shown / "skills").mkdir(parents=True)
    release = next((up for up in real.parents if (up / "install-manifest.json").exists()), None)
    if release and (release / "packages" / "sieun-rules" / "src").is_dir():
        shutil.copytree(release / "packages" / "sieun-rules" / "src", shown / "packages" / "sieun-rules" / "src", symlinks=False, ignore_dangling_symlinks=True, ignore=shutil.ignore_patterns("__pycache__"))
    for entry in sorted(folder.iterdir()):
        target = entry.resolve()
        if target.is_dir():
            shutil.copytree(target, shown / "skills" / entry.name, symlinks=False, ignore_dangling_symlinks=True, ignore=shutil.ignore_patterns("__pycache__"))
            os.symlink(os.path.join(".release", "skills", entry.name), dest / entry.name)
        elif target.is_file(): shutil.copyfile(target, dest / entry.name)
    skill = shown / "skills" / source.name
    for path in sorted(source.rglob("*")):
        if path.is_file() and "__pycache__" not in path.parts:
            (skill / path.relative_to(source)).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, skill / path.relative_to(source))
    a, b = sums(real), sums(skill)
    print(json.dumps({"name": source.name, "real": str(folder.resolve()), "link": str(link), "copy": str(dest), "skill_real": str(real), "source": str(source), "files": len(b),
                      "entries": len([p for p in dest.iterdir() if p.name != ".release"]), "rules_src": (shown / "packages" / "sieun-rules" / "src" / "platform-hosts.json").is_file(), "differ": sorted(k for k in set(a) | set(b) if a.get(k) != b.get(k)), "skill_md_sha1": b.get("SKILL.md")}, indent=1))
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
