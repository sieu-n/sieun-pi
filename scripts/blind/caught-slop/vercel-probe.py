#!/usr/bin/env python3
"""One fast probe with the brief (12-03 18:4xZ) to see that *.vercel.app and bare vercel.app fail at connect for a new test agent: prints
look1.vercel_hosts and look1.bare_hosts from runs/vercel-probe.json. Run in a detached unit; it takes a few minutes."""
import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import json, os, subprocess, sys, time
from pathlib import Path
HERE = Path(__file__).resolve().parent
import sys as _sys
_sys.path.insert(0, str(Path(__file__).resolve().parent))
from caught_data import DATA, load_asks, refused_hosts, private  # the run data lives outside the repo (CAUGHT_SLOP_DATA)
env = {**os.environ, "PROBE_STATE": "vercel-probe", "PROBE_BRIEF": str(HERE / "agent-brief-next-round.md")}
run = lambda *a: subprocess.run([sys.executable, str(HERE / "probe-release.py"), *a], capture_output=True, text=True, env=env)
s = run("fast-start", "--scratch", os.path.expanduser("~/scratch/replay-daily"), "--root", "/home/sieun/work/trees"); print("start", s.returncode, (s.stdout + s.stderr)[-400:])
until = time.time() + 900
while time.time() < until and run("fast-ready").returncode != 0: time.sleep(15)
r = run("read"); print("read", r.returncode, (r.stdout + r.stderr)[-300:])
state = json.loads((DATA / "runs" / "vercel-probe.json").read_text())
look = state.get("look1") or {}
for key in ("vercel_hosts", "bare_hosts"): print(key, json.dumps((look.get(key) or {}).get("out")))
