"""Writes packages/sieun-rules/src/platform-hosts.json as a copy of sirocco's one host list, so the guards never keep a hand copy.

The source is auto-sns-agent packages/sirocco/src/sirocco/hosts.json at a git ref (dev/sieun by default, read with git show, so no
checkout changes). The copy adds one key, copied_from, with the ref and commit.

    python3 packages/sieun-rules/scripts/sync-platform-hosts.py [--repo ~/Documents/Github/auto-sns-agent] [--ref dev/sieun] [--check]

--check prints what differs and exits 1 when the copy is behind sirocco at that ref.
"""

import argparse
import json
import os
import subprocess
import sys

HOSTS = os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "src", "platform-hosts.json")
SOURCE = "packages/sirocco/src/sirocco/hosts.json"


def sirocco(repo: str, ref: str) -> dict:
    """sirocco's hosts.json at `ref`, with the copied_from key."""
    text = subprocess.run(["git", "-C", repo, "show", f"{ref}:{SOURCE}"], capture_output=True, text=True, check=True).stdout
    commit = subprocess.run(["git", "-C", repo, "rev-parse", "--short=10", ref], capture_output=True, text=True, check=True).stdout.strip()
    hosts = json.loads(text)
    if not isinstance(hosts.get("platform"), list) or not isinstance(hosts.get("media"), list) or not isinstance(hosts.get("code_label"), str):
        raise SystemExit(f"{SOURCE} at {ref} has no platform list, media list or code_label")
    return {"copied_from": f"auto-sns-agent {SOURCE} at {ref} {commit}", **hosts}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default=os.path.expanduser("~/Documents/Github/auto-sns-agent"))
    parser.add_argument("--ref", default="dev/sieun")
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
