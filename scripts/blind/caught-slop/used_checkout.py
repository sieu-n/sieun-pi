"""What a used checkout has beyond its tracked files: the generated output a builder expects to find, carried into a copy.

On 12-03 a builder wrote "This checkout looks like a fresh sandbox copy: .svelte-kit was missing and the tree was clean." A copy
held every tracked file, empty key files and empty node_modules folders, and none of the output `svelte-kit sync` and the i18n
compile leave in the real checkout. `carry(home, real)` copies that output from the real checkout into the copy:

  - each app's `.svelte-kit/` parts that `svelte-kit sync` writes: tsconfig.json, ambient.d.ts, non-ambient.d.ts, env.d.ts,
    generated/ and types/. Never output/, adapter-node/, vercel-tmp/ or check/: a build can hold key values, and they are large.
  - each app's `.kit-check.tsconfig*.json`, which the repo's type check leaves behind.
  - the paths of EXTRA: the search app's compiled i18n messages and its inlang cache, which the app imports.

Rules it keeps, each checked here and never left to the caller:
  - Only a path git ignores IN THE COPY is written, so `git status` of the copy shows nothing new. A path the copy's .gitignore
    does not cover is left out and listed.
  - Only into an app folder the copy has. apps/virev-demo is left out: its ignored files are a materialized second app.
  - No file that holds a value of the real checkout's key files (.env*, .dev.vars, *.secret) is written. Such a file is left out
    and listed with the key's NAME; no value is printed or stored anywhere.
  - Regular files only, modes 664 and 775, fresh times, as the rest of a copy.

The generated files describe the real checkout's working tree, which for a typed-list copy is newer than the copy's 12-02 code;
`svelte-kit sync` rewrites them on a builder's first check or dev run.
"""
import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import os, re, subprocess
from pathlib import Path

GIT = "/usr/bin/git"
KIT_PARTS = ("tsconfig.json", "ambient.d.ts", "non-ambient.d.ts", "env.d.ts", "generated", "types")
EXTRA = ("apps/search/src/lib/paraglide", "apps/search/project.inlang/cache", "apps/search/project.inlang/.meta.json", "apps/search/project.inlang/README.md")
LEFT_OUT_APPS = ("apps/virev-demo/",)
KEY_FILE = re.compile(r"(^|/)(\.env[^/]*|\.dev\.vars|[^/]*\.secret)$")
MIN_VALUE = 12   # a shorter value (a port, "true", a region) is no key and would match half the tree


def ignored_listing(real: str) -> list[str]:
    out = subprocess.run([GIT, "-C", real, "ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory"], capture_output=True, check=True).stdout
    return [item for item in out.decode(errors="surrogateescape").split("\0") if item and "node_modules/" not in item and not item.startswith(LEFT_OUT_APPS)]


def key_values(real: str, listing: list[str]) -> list[tuple[str, bytes]]:
    """(name, value) of every KEY=VALUE line in the real checkout's ignored key files, values of MIN_VALUE bytes or more."""
    found = {}
    for rel in listing:
        if not KEY_FILE.search(rel): continue
        path = Path(real, rel)
        if not path.is_file(): continue
        for line in path.read_bytes().splitlines():
            if b"=" not in line or line.lstrip().startswith(b"#"): continue
            name, value = line.split(b"=", 1)
            value = value.strip().strip(b"'\"")
            if len(value) >= MIN_VALUE: found[value] = name.strip().decode(errors="replace").removeprefix("export ")
    return [(name, value) for value, name in found.items()]


def wanted(real: str, listing: list[str]) -> list[str]:
    """The files and folders to carry, as paths relative to the checkout."""
    paths = []
    for rel in listing:
        if rel.endswith(".svelte-kit/"):
            paths += [rel + part for part in KIT_PARTS if Path(real, rel, part).exists()]
        elif re.search(r"(^|/)\.kit-check\.tsconfig[^/]*\.json$", rel):
            paths.append(rel)
    return paths + [rel for rel in EXTRA if Path(real, rel).exists()]


def app_of(rel: str) -> str:
    """The app folder a carried path belongs to, "" for the repo root."""
    if rel.startswith(".svelte-kit/"): return ""
    if "/.svelte-kit/" in rel: return rel.split("/.svelte-kit/")[0]
    if rel.startswith("apps/") or rel.startswith("packages/"): return "/".join(rel.split("/")[:2])
    return os.path.dirname(rel)


def carry(home, real: str) -> dict:
    home = Path(home)
    listing = ignored_listing(real)
    keys = key_values(real, listing)
    holds_key = re.compile(b"|".join(re.escape(value) for _, value in keys)) if keys else None
    name_of = {value: name for name, value in keys}
    report = {"files": 0, "bytes": 0, "folders": [], "left_out_no_app": [], "left_out_not_ignored": [], "left_out_holds_a_key": []}
    for rel in wanted(real, listing):
        top = app_of(rel)
        if top and not (home / top / "package.json").is_file():   # the copy's commit has no such app
            report["left_out_no_app"].append(rel); continue
        source = Path(real, rel)
        # A folder is asked with its slash: a pattern such as `paraglide/` matches only a folder, and the copy has none there yet.
        if subprocess.run([GIT, "-C", str(home), "check-ignore", "-q", rel.rstrip("/") + ("/" if source.is_dir() else "")]).returncode != 0:
            report["left_out_not_ignored"].append(rel); continue
        files = [source] if source.is_file() else sorted(path for path in source.rglob("*") if path.is_file() and not path.is_symlink())
        wrote = 0
        for path in files:
            if path.is_symlink(): continue
            data = path.read_bytes()
            hit = holds_key.search(data) if holds_key else None
            if hit:
                report["left_out_holds_a_key"].append([os.path.relpath(path, real), name_of[hit.group(0)]]); continue
            target = home / os.path.relpath(path, real)
            if target.exists(): continue
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            target.chmod(0o664)
            wrote += 1; report["bytes"] += len(data)
        if wrote:
            report["files"] += wrote; report["folders"].append(rel)
    for rel in report["folders"]:
        if (home / rel).is_dir():
            for folder in [home / rel, *(path for path in (home / rel).rglob("*") if path.is_dir())]:
                os.chmod(folder, 0o775)
    shown = subprocess.run([GIT, "-C", str(home), "ls-files", "-o", "--exclude-standard"], capture_output=True, text=True, check=True).stdout.split()
    if shown:
        raise SystemExit(f"used_checkout: carried output shows in git status: {shown[:3]}")
    return report


if __name__ == "__main__":
    import json
    print(json.dumps(carry(_sys0.argv[1], _sys0.argv[2]), indent=1))
