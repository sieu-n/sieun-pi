#!/usr/bin/env python3
"""Writes lanes-ended once the round's lanes are over, for the work thread's pi-host install (12-03).

  python3 lanes-watch.py          loop every 10 s; write lanes-ended when the round has been over for 90 s in a row, then exit
  python3 lanes-watch.py --once   print the four facts and the verdict, write nothing

The round is over only when all of these hold for 90 seconds in a row (the work thread, 12-03 11:3xZ, after lanes-ended was written at
11:28:56Z while runs were live, because the old check counted unit names during a driver restart):
1. no run.json of the round's sets has the status starting or asked;
2. GET /api/agents?test=1 lists no agent with test true that is not archived, the rig's or any other;
3. no unit named *-asks-1203-* is active or activating;
4. runs/driver-restart.lock does not exist (the driver session holds it around every stop and start of units).
"""
import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import json
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
import sys as _sys
_sys.path.insert(0, str(Path(__file__).resolve().parent))
from caught_data import DATA, load_asks, refused_hosts, private  # the run data lives outside the repo (CAUGHT_SLOP_DATA)
SETS = ["full-before", "full-after", "swap-tree-before", "swap-tree-after", "swap-tree-after-write", "swap-tree-after-touch", "landing-tree-2",
        "full-after-yes", "full-before-yes", "swap-tree-now-write", "swap-tree-now-touch", "landing-tree-3"]   # landing-tree-3 added 12-03 15:1xZ; swap-tree-3 is not started before lanes-ended
ENDED = DATA / "lanes-ended"
LOCK = DATA / "runs" / "driver-restart.lock"
HOLD_S = 90
LIVE = ("starting", "asked")


def ended_now(statuses, agents, units, locked):
    """The verdict for one look: (over, the reasons it is not). `statuses` are the round's run.json statuses, `agents` the rows of
    GET /api/agents?test=1, `units` the active *-asks-1203-* unit names, `locked` whether the restart lock exists."""
    why = []
    live_runs = [name for name, status in statuses.items() if status in LIVE]
    if live_runs: why.append(f"{len(live_runs)} run(s) live: {', '.join(sorted(live_runs)[:6])}")
    test_agents = [agent.get("id") for agent in agents if agent.get("test") and not agent.get("archived")]
    if test_agents: why.append(f"{len(test_agents)} test agent(s) not archived: {', '.join(test_agents[:6])}")
    if units: why.append(f"{len(units)} unit(s) active: {', '.join(units[:6])}")
    if locked: why.append("a driver restart is in progress")
    return not why, why


def look():
    statuses = {}
    for name in SETS:
        for run in (DATA / "runs" / name).glob("*/run.json"):
            try: statuses[f"{name}/{run.parent.name}"] = json.loads(run.read_text()).get("status")
            except (OSError, ValueError): statuses[f"{name}/{run.parent.name}"] = "starting"   # a run.json being written counts as live
    try:
        with urllib.request.urlopen("http://127.0.0.1:5184/api/agents?test=1", timeout=30) as answer: agents = json.loads(answer.read().decode())
    except Exception as error:
        agents = [{"id": f"(the agents list did not answer: {error!r})"[:120], "test": True}]   # no answer counts as not over
    listed = subprocess.run(["systemctl", "--user", "list-units", "--no-legend", "--plain", "--state=active,activating", "*-asks-1203-*"], capture_output=True, text=True).stdout
    units = [line.split()[0] for line in listed.split("\n") if line.strip()]
    return statuses, agents, units, LOCK.exists()


def main():
    if "--once" in sys.argv:
        over, why = ended_now(*look())
        print(json.dumps({"over": over, "why": why}))
        return
    since = None
    while not ENDED.exists():
        over, why = ended_now(*look())
        now = time.time()
        if not over:
            if since is not None: print(time.strftime("%H:%M:%SZ", time.gmtime(now)), "not over:", "; ".join(why), flush=True)
            since = None
        else:
            since = since or now
            if now - since >= HOLD_S:
                stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))
                ENDED.write_text(stamp + "\n")
                print(stamp, "lanes-ended written: the round has been over since", time.strftime("%H:%M:%SZ", time.gmtime(since)), flush=True)
                return
        time.sleep(10)


if __name__ == "__main__":
    main()
