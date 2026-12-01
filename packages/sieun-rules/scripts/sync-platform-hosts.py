"""Writes the media half of packages/sieun-rules/src/platform-hosts.json from sirocco's own source, so the guards never keep a hand copy.

The platform half comes from Crawler guy's wiki page domains/platform-apis/platform-read-hosts.html. The media hosts and the page-code label come from auto-sns-agent
packages/sirocco/src/sirocco/egress.py (MEDIA_HOSTS and _CODE_HOST) at a git ref, origin/staging by default.

    python3 packages/sieun-rules/scripts/sync-platform-hosts.py [--repo ~/Documents/Github/auto-sns-agent] [--ref origin/staging] [--check]

--check prints the difference and exits 1 when the file is behind sirocco at that ref.
"""

import argparse
import ast
import json
import os
import subprocess
import sys

HOSTS = os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "src", "platform-hosts.json")
EGRESS = "packages/sirocco/src/sirocco/egress.py"


def sirocco(repo: str, ref: str) -> dict:
    """MEDIA_HOSTS, the _CODE_HOST pattern and the commit they came from."""
    source = subprocess.run(["git", "-C", repo, "show", f"{ref}:{EGRESS}"], capture_output=True, text=True, check=True).stdout
    commit = subprocess.run(["git", "-C", repo, "rev-parse", "--short=10", ref], capture_output=True, text=True, check=True).stdout.strip()
    media, code = None, None
    for node in ast.parse(source).body:
        target = node.target if isinstance(node, ast.AnnAssign) else node.targets[0] if isinstance(node, ast.Assign) else None
        name = getattr(target, "id", None)
        if name == "MEDIA_HOSTS":
            media = [elt.value for elt in node.value.elts]
        elif name == "_CODE_HOST":
            code = node.value.args[0].value
    if media is None or code is None:
        raise SystemExit(f"{EGRESS} at {ref} has no MEDIA_HOSTS tuple or _CODE_HOST pattern")
    return {"media_hosts": media, "code_host_label": code, "media_source": f"auto-sns-agent {EGRESS} MEDIA_HOSTS and _CODE_HOST at {ref} {commit}"}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default=os.path.expanduser("~/Documents/Github/auto-sns-agent"))
    parser.add_argument("--ref", default="origin/staging")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    with open(HOSTS, encoding="utf-8") as handle:
        current = json.load(handle)
    fresh = {**current, **sirocco(args.repo, args.ref)}
    if args.check:
        stale = {k: (current.get(k), fresh[k]) for k in ("media_hosts", "code_host_label") if current.get(k) != fresh[k]}
        for key, (have, want) in stale.items():
            print(f"{key}: platform-hosts.json has {have}, sirocco at {args.ref} has {want}", file=sys.stderr)
        return 1 if stale else 0
    with open(HOSTS, "w", encoding="utf-8") as handle:
        json.dump(fresh, handle, indent=2)
        handle.write("\n")
    print(fresh["media_source"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
