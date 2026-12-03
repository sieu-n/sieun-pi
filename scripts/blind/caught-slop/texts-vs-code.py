#!/usr/bin/env python3
"""What the typed-list copy's skill and rule texts say that its 12-02 code does not hold (the parent, 12-03 19:4xZ).

A daily typed copy holds the fixture commit's code with the app repo's .agents/skills/ and .claude/rules/ trees and AGENTS.md from a
later commit (the texts commit). This script reads both commits with git object reads in the real checkout and prints JSON:
  name_fix       every line added under the two trees between the fixture and the texts commit that names c281, c282,
                 customerWorkspaces, crawl access, house orgs, staff emails or an owner-rows seed: file and line.
  missing_paths  every repo path a skill or rule file at the texts commit names (apps/, convex/, packages/, scripts/, docs/, ops/,
                 tests/) that is neither a file nor a folder in the fixture tree: file, path, and whether the texts commit has it.

Usage: python3 texts-vs-code.py [--fixture <sha>] [--texts <sha>]   (defaults: the fixture commit and the real checkout's HEAD)
"""
import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import json
import re
import subprocess
import sys

REAL = "/home/sieun/Documents/Github/auto-sns-agent"
FIXTURE = "9a83edd6aa86db09e34a6f77d6580244eac43331"
TREES = [".agents/skills", ".claude/rules"]
FIX_WORDS = re.compile(r"\bc281\b|\bc282\b|customerWorkspaces|crawl[ -]access|house[ _-]?orgs?\b|houseOrgs|staff[ _-]?emails?|STAFF_EMAILS|owner[ -]rows?\b[^.\n]{0,40}seed|seed[^.\n]{0,40}owner[ -]rows?|OwnersSeed", re.I)
IGNORED = re.compile(r"(?:^|/)(?:\.env[\w.]*|node_modules|\.svelte-kit|\.venv|\.picker-tmp)(?:/|$)")
PATH = re.compile(r"(?<![\w./-])((?:apps|convex|packages|scripts|docs|ops|tests)/[\w@.\-\[\]()+/]*[\w\])])")


def git(*args):
    return subprocess.run(["git", "-C", REAL, *args], capture_output=True, text=True, check=True).stdout


def tree_paths(commit):
    files = set(git("ls-tree", "-r", "--name-only", commit).split("\n")) - {""}
    folders = {"/".join(path.split("/")[:n]) for path in files for n in range(1, path.count("/") + 1)}
    return files, folders


def name_fix(fixture, texts):
    found = []
    diff = git("diff", "--unified=0", fixture, texts, "--", *TREES)
    current = None
    for line in diff.split("\n"):
        if line.startswith("+++ "): current = line[6:] if line.startswith("+++ b/") else None
        elif line.startswith("+") and current and FIX_WORDS.search(line):
            found.append({"file": current, "line": line[1:].strip()[:400]})
    return found


def missing_paths(fixture, texts):
    old_files, old_folders = tree_paths(fixture)
    new_files, new_folders = tree_paths(texts)
    found, seen = [], set()
    for name in git("ls-tree", "-r", "--name-only", texts, "--", *TREES).split("\n"):
        if not name.endswith((".md", ".mdc", ".txt")): continue
        text = git("show", f"{texts}:{name}")
        for hit in PATH.finditer(text):
            path = re.sub(r"[.)\]]+$", "", hit.group(1).split("#")[0]).rstrip("/")
            if "*" in path or "<" in path or "{" in path or not path or (name, path) in seen: continue
            seen.add((name, path))
            if IGNORED.search(path): continue   # a local-only path git never holds (.env files, node_modules, build caches)
            if path.startswith("tests/") and path not in old_files and path not in old_folders:
                app = re.match(r"\.agents/skills/apps/([\w-]+)/|\.claude/rules/app-([\w-]+)\.md", name)
                if app: path = f"apps/{app.group(1) or app.group(2)}/{path}"   # an app's skill names its tests from the app folder
            if path in old_files or path in old_folders: continue
            found.append({"file": name, "path": path, "at_texts_commit": path in new_files or path in new_folders})
    return found


def report(fixture=FIXTURE, texts=None):
    texts = texts or git("rev-parse", "HEAD").strip()
    stat = git("diff", "--shortstat", fixture, texts, "--", *TREES).strip()
    return {"fixture": fixture, "texts": texts, "trees_diff": stat, "name_fix": name_fix(fixture, texts), "missing_paths": missing_paths(fixture, texts)}


if __name__ == "__main__":
    args = sys.argv[1:]
    out = report(args[args.index("--fixture") + 1] if "--fixture" in args else FIXTURE, args[args.index("--texts") + 1] if "--texts" in args else None)
    print(json.dumps(out, indent=1))
