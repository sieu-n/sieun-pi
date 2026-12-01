"""Writes packages/sieun-rules/src/platform-hosts.json as a copy of sirocco's one host list, so the guards never keep a hand copy.

The source is auto-sns-agent packages/sirocco/src/sirocco/hosts.json at a git ref (origin/staging by default, read with git show, so
no checkout changes). The copy adds one key, copied_from, with the ref and commit. Run `git fetch origin staging` in auto-sns-agent first.

    python3 packages/sieun-rules/scripts/sync-platform-hosts.py [--repo ~/Documents/Github/auto-sns-agent] [--ref origin/staging] [--check]

--check prints what differs and exits 1 when the copy is behind sirocco at that ref. The Skills and tools duty (d5) runs it each day as
its platform_hosts check. Both modes exit 1 on an entry whose match the guards cannot apply, so no guard reads an entry it would skip.
"""

import argparse
import json
import os
import re
import subprocess
import sys

HOSTS = os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "src", "platform-hosts.json")
SOURCE = "packages/sirocco/src/sirocco/hosts.json"


def entry_error(entry, media: bool) -> str | None:
    """Why the guards cannot apply `entry`, or None, by sirocco.egress._entry's rule: a suffix or exact entry names a host, a pattern entry
    names a regular expression a host must fully match, and a media entry is suffix only."""
    if not isinstance(entry, dict):
        return "is no object"
    match = entry.get("match")
    if media and match != "suffix":
        return f"is a media entry with match {match!r}; every media entry is suffix"
    if match in ("suffix", "exact"):
        return None if isinstance(entry.get("host"), str) and entry["host"] else f"has match {match} and no host"
    if match == "pattern":
        if not isinstance(entry.get("pattern"), str) or not entry["pattern"]:
            return "has match pattern and no pattern"
        try:
            re.compile(entry["pattern"])
        except re.error as error:
            return f"has a pattern that does not compile: {error}"
        return None
    return f"has match {match!r}, which the guards in packages/sieun-rules cannot apply; teach them and this script first"


def sirocco(repo: str, ref: str) -> dict:
    """sirocco's hosts.json at `ref`, with the copied_from key."""
    text = subprocess.run(["git", "-C", repo, "show", f"{ref}:{SOURCE}"], capture_output=True, text=True, check=True).stdout
    commit = subprocess.run(["git", "-C", repo, "rev-parse", "--short=10", ref], capture_output=True, text=True, check=True).stdout.strip()
    hosts = json.loads(text)
    if not isinstance(hosts.get("platform"), list) or not isinstance(hosts.get("media"), list) or not isinstance(hosts.get("code_label"), str):
        raise SystemExit(f"{SOURCE} at {ref} has no platform list, media list or code_label")
    bad = [f"{key} entry {entry}: {error}" for key in ("platform", "media") for entry in hosts[key] if (error := entry_error(entry, key == "media"))]
    if bad:
        raise SystemExit("\n".join(f"{SOURCE} at {ref}: {line}" for line in bad))
    return {"copied_from": f"auto-sns-agent {SOURCE} at {ref} {commit}", **hosts}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default=os.path.expanduser("~/Documents/Github/auto-sns-agent"))
    parser.add_argument("--ref", default="origin/staging")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    fresh = sirocco(args.repo, args.ref)
    if args.check:
        with open(HOSTS, encoding="utf-8") as handle:
            current = json.load(handle)
        stale = sorted(k for k in set(current) | set(fresh) if k != "copied_from" and current.get(k) != fresh.get(k))
        for key in stale:
            print(f"{key}: platform-hosts.json differs from sirocco hosts.json at {args.ref}", file=sys.stderr)
        return 1 if stale else 0
    with open(HOSTS, "w", encoding="utf-8") as handle:
        json.dump(fresh, handle, indent=2, ensure_ascii=False)
        handle.write("\n")
    print(fresh["copied_from"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
