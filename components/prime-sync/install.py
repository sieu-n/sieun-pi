#!/usr/bin/env python3
"""Install prime-sync from one commit and run it every minute.

usage: python3 -B components/prime-sync/install.py --ref <commit> [--host <name>] [--state-repo <url>] [--for-you-agent <agent id>]

Copies sync.py from <commit> to ~/.local/share/prime-sync, writes ~/.config/prime-sync/sync.json, makes the two 0600 deploy keys
deploy-sieun-pi and deploy-prime-shared-state and a known_hosts file with GitHub's ed25519 host key there, clones the state repo,
installs the launchd job com.sieun.prime-sync on macOS and runs one sync. --for-you-agent writes sync.json's forYouAgent, the sw factory
agent whose board gets the todo when the checkout stops following main; a box with none gets no todo, and each install says so.
On Linux (us-metal02) the Komodo Procedure m02-prime-sync runs ~/.local/share/prime-sync/sync.py every minute in the job service
prime-sync of the Stack box-sieun-pi (auto-sns-agent apps/infra/box/compose.sieun-pi.yml), so the installer schedules nothing there.
The launchd job runs /opt/homebrew/bin/python3 when that exists, else the Python that ran this installer:
launchd jobs under /usr/bin/python3 get "Operation not permitted" in ~/Documents, and on 10-18 at 08:28Z a reinstall run as
`python3 install.py` over ssh put the Command Line Tools Python in the plist and stopped the Mac's sync for over two hours.
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
HOME = Path.home()
SHARE = HOME / ".local/share/prime-sync"
CONFIG = HOME / ".config/prime-sync/sync.json"
STATE_REPO = "git@github.com:sieu-n/prime-shared-state.git"
CHECKOUT_REPO = "git@github.com:sieu-n/sieun-pi.git"
# GitHub's published ed25519 host key, SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU (https://api.github.com/meta, 12-03).
GITHUB_HOST_KEY = "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"
MAC_PYTHON = "/opt/homebrew/bin/python3"
PYTHON = MAC_PYTHON if platform.system() == "Darwin" and os.path.exists(MAC_PYTHON) else sys.executable
LABEL = "com.sieun.prime-sync"
GIT_ENV = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}


def write(path: Path, text: str, mode: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(text)
    os.chmod(temporary, mode)
    os.replace(temporary, path)


def deploy_key(url: str, host: str) -> Path:
    """The key pair ~/.config/prime-sync/deploy-<repo>, made once. GitHub must list its .pub as a deploy key of that repo (README)."""
    key = CONFIG.parent / f"deploy-{url.rsplit('/', 1)[1].removesuffix('.git')}"
    if not key.exists():
        key.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", f"prime-sync {host} {url}", "-f", str(key)], check=True)
    os.chmod(key, 0o600)
    print(f"{url} deploy key: {key.with_suffix('.pub').read_text().strip()}")
    return key


def ssh_env(key: Path | None) -> dict[str, str]:
    if key is None:
        return GIT_ENV
    return {**GIT_ENV, "GIT_SSH_COMMAND": f"ssh -F /dev/null -i '{key}' -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes "
                                          f"-o StrictHostKeyChecking=yes -o UserKnownHostsFile='{CONFIG.parent / 'known_hosts'}'"}


def git(*args: str) -> str:
    return subprocess.run(["git", "-C", str(REPO), *args], env=GIT_ENV, check=True, capture_output=True, text=True).stdout


def launchd_plist(script: Path) -> str:
    path = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LABEL}</string>
  <key>ProgramArguments</key><array><string>{PYTHON}</string><string>-B</string><string>{script}</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>{path}</string></dict>
  <key>StartInterval</key><integer>60</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>{SHARE / 'sync.err'}</string>
</dict>
</plist>
"""


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--ref", required=True)
    parser.add_argument("--host")
    parser.add_argument("--state-repo")
    parser.add_argument("--for-you-agent")
    args = parser.parse_args()
    sha = git("rev-parse", "--verify", f"{args.ref}^{{commit}}").strip()
    script = SHARE / "sync.py"
    write(script, git("show", f"{sha}:components/prime-sync/sync.py"), 0o755)
    write(SHARE / "release.json", json.dumps({"sha": sha, "installedAt": datetime.now(timezone.utc).isoformat(timespec="seconds")}) + "\n", 0o644)

    config = json.loads(CONFIG.read_text()) if CONFIG.exists() else {}
    config.update({"checkout": str(REPO), "agentDir": config.get("agentDir", "~/.prime/agent"),
                   "stateDir": config.get("stateDir", str(SHARE / "state")),
                   "stateRepo": args.state_repo or STATE_REPO, "checkoutRepo": CHECKOUT_REPO})
    if args.host:
        config["host"] = args.host
    if args.for_you_agent:
        config["forYouAgent"] = args.for_you_agent
    write(CONFIG, json.dumps(config, indent=2) + "\n", 0o600)
    (CONFIG.parent / "github-token").unlink(missing_ok=True)
    write(CONFIG.parent / "known_hosts", GITHUB_HOST_KEY + "\n", 0o600)
    host = config.get("host") or platform.node().split(".")[0]
    keys = {url: deploy_key(url, host) for url in (CHECKOUT_REPO, config["stateRepo"]) if url.startswith("git@github.com:")}
    state = Path(os.path.expanduser(config["stateDir"]))
    if not (state / ".git").exists():
        subprocess.run(["git", "clone", "--quiet", config["stateRepo"], str(state)], env=ssh_env(keys.get(config["stateRepo"])), check=True)
    subprocess.run(["git", "-C", str(state), "remote", "set-url", "origin", config["stateRepo"]], env=GIT_ENV, check=True)

    first = subprocess.run([PYTHON, "-B", str(script)], env=GIT_ENV, capture_output=True, text=True)
    sys.stdout.write(first.stdout + first.stderr)
    if platform.system() == "Linux":
        print("the Komodo Procedure m02-prime-sync runs the sync on this box every minute")
    else:
        plist = HOME / "Library/LaunchAgents" / f"{LABEL}.plist"
        write(plist, launchd_plist(script), 0o644)
        domain = f"gui/{os.getuid()}"
        subprocess.run(["launchctl", "bootout", f"{domain}/{LABEL}"], capture_output=True)
        subprocess.run(["launchctl", "bootstrap", domain, str(plist)], check=True)
    if not config.get("forYouAgent"):
        print(f"{CONFIG} names no forYouAgent, so a blocked checkout gets no For you todo; pass --for-you-agent <agent id>")
    print(f"prime-sync {sha[:7]} installed; status in {SHARE / 'status.json'}")
    return first.returncode


if __name__ == "__main__":
    sys.exit(main())
