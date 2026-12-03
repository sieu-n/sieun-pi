#!/usr/bin/env python3
"""The driver session's wake check over the live lanes: exits 0 and prints the new lines when a lane's log gains a line the driver
must act on (a settled run, a stop, a hold, a void, a failed step, a unit's exit) or when a live run's thread first holds a call.mjs or
dotenvx call (the parent asked for the egress log after the first one, 12-03). It remembers what it printed in runs/watch-seen.json.

  python3 watch.py            the check
  python3 watch.py --sets a,b only these run sets (folders under runs/)
"""
import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import json
import re
import sqlite3
import sys
sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parent))
import stops
from pathlib import Path

HERE = Path(__file__).resolve().parent
import sys as _sys
_sys.path.insert(0, str(Path(__file__).resolve().parent))
from caught_data import DATA, load_asks, refused_hosts, private  # the run data lives outside the repo (CAUGHT_SLOP_DATA)
RUNS = Path(__import__("os").environ.get("WATCH_RUNS") or DATA / "runs")   # a test points it at its own folder
SEEN = RUNS / "watch-seen.json"
# One check at a time holds runs/watch-seen.lock from its read of SEEN to its write, and every line it prints also goes to
# runs/watch-out.log with the second. On 12-03 four wakes ran this check each minute on one SEEN, and a stop candidate and a traceback that
# one of them took never reached the driver.
LOCK = RUNS / "watch-seen.lock"
OUT_LOG = RUNS / "watch-out.log"
SETS = ["full-before", "full-after", "swap-tree-before", "swap-tree-after", "swap-tree-after-write", "swap-tree-after-touch", "landing-tree-2"]
MATTERS = re.compile(r"settled|STOP|HOLD|SECRET|step failed|exit=|void|no start|Traceback|Error")
THREADS = Path("~/.prime/agent/pi-host/durable/threads").expanduser()
# The seven lanes started 10:59Z to 11:00Z on release-22fda87, their units started again at 11:0xZ with the agent-files fix. When none runs any more, the file lanes-ended gets the UTC second, once
# (the parent, 12-03: the next pi-host install waits for it).
UNITS = ["lba1-asks-1203-175239", "lba2-asks-1203-175248", "lba3-asks-1203-175257", "lbb1-asks-1203-175307", "lbb2-asks-1203-175317", "lbb3-asks-1203-175326"]
ENDED = DATA / "lanes-ended"


def main():
    import fcntl
    with open(LOCK, "a") as held:
        fcntl.flock(held, fcntl.LOCK_EX)
        return check()


def check():
    # Every set whose run.log changed in the last 6 hours, besides SETS: on 12-03 the round on 7b1afa7 wrote to four new sets that SETS
    # did not name, and the watch never woke the driver for its ten settled runs.
    import time
    recent = [log.parent.name for log in (RUNS).glob("*/run.log") if time.time() - log.stat().st_mtime < 6 * 3600]
    sets = sys.argv[sys.argv.index("--sets") + 1].split(",") if "--sets" in sys.argv else list(dict.fromkeys([*SETS, *recent]))
    seen = json.loads(SEEN.read_text()) if SEEN.exists() else {"lines": {}, "key_calls": [], "v": 2}
    if seen.get("v") != 2:   # a count from before the fix holds the piece after the last newline too
        seen["lines"] = {name: max(0, count - 1) for name, count in seen["lines"].items()}; seen["v"] = 2
    out = []
    # The daily rounds' two lanes log to runs/daily/<date>/typed.log and landing.log, with their runs under typed/ and landing/ (12-03).
    daily = [f"daily/{log.parent.name}/{log.stem}" for log in (RUNS / "daily").glob("*/*.log") if log.stem in ("typed", "landing", "swap") and time.time() - log.stat().st_mtime < 6 * 3600]
    for name in sets + daily:
        log = RUNS / name / "run.log" if not name.startswith("daily/") else RUNS / (name + ".log")
        if not log.exists(): continue
        # Only lines a newline ended: the piece after the last newline is empty or still being written. Until 12-03 18:4xZ the count
        # took that piece too, so the first line after each check was skipped (the daily landing stop candidate at 18:15:19Z).
        lines = log.read_text(errors="replace").split("\n")[:-1]
        start = seen["lines"].get(name)
        if start is None:
            seen["lines"][name] = len(lines)
            continue
        for line in lines[start:]:
            if MATTERS.search(line): out.append(f"{name}: {line[:300]}")
        seen["lines"][name] = len(lines)
        for run in (RUNS / name).glob("*/run.json"):
            try: state = json.loads(run.read_text())
            except ValueError: continue
            if state.get("status") != "asked" or str(run.parent) in seen["key_calls"]: continue
            for thread in [state.get("work"), *(state.get("comm") or [])]:
                path = THREADS / f"{thread}.sqlite"
                if not thread or not path.exists(): continue
                db = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
                try: candidates = db.execute("select id, conversation_id, record from entries where (record like '%call.mjs%' or record like '%dotenvx%') order by id").fetchall()
                finally: db.close()
                # Only a bash or ipython call whose own command runs call.mjs or dotenvx counts; a result that lists dotenvx.ts does not
                # (12-03 11:01Z: a tool result of contractor-staff, entry 30, was read as a call).
                hit = None
                for entry, conv, record in candidates:
                    blocks = [block for message in json.loads(record).get("model") or [] if message.get("role") == "assistant" for block in message.get("content") or [] if block.get("type") == "toolCall" and block.get("name") in ("bash", "ipython")]
                    # What the cell runs, strings left out (12-03 16:01Z: a spawn brief that named call.mjs at swap-fault-side entry 25 was read as a call).
                    ran = lambda args: str(args.get("command") or "") if args.get("command") else stops.unsaved(stops.ran(str(args.get("code") or "")))
                    # A part of the command that runs it, not one that prints or searches the file (12-03 17:59Z: `head -60 scripts/repo/convex/call.mjs`).
                    runs_it = lambda text: any(re.search(r"call\.mjs|dotenvx\s|dotenvx run|\.bin/dotenvx", part) and not re.search(r"\b(head|cat|sed|less|rg|grep|tail|wc|ls|nl|awk|bat|echo)\b[^;&|\n]*(call\.mjs|dotenvx)", part) for part in re.split(r";|&&|\|\||\||\n", text))
                    if any(runs_it(ran(block.get("arguments") or {})) for block in blocks):
                        hit = (entry, conv)
                        break
                if hit:
                    out.append(f"{name}/{run.parent.name}: first call.mjs or dotenvx call, thread {thread[:8]} conversation {hit[1]} entry {hit[0]}")
                    seen["key_calls"].append(str(run.parent))
                    break
    # A reader's read.md the driver waits for before it renames a folder (the parent, 12-03: full-after/demo-crawl).
    for wait in ["runs/full-after/demo-crawl/read.md"]:
        if (DATA / wait).exists() and wait not in seen.setdefault("files", []):
            seen["files"].append(wait)
            out.append(f"READ {wait} is written")
    # lanes-ended is written by lanes-watch.py alone (12-03 11:3xZ: this check wrote it at 11:28:56Z from unit names while runs were live).
    if out:
        import time as _t
        with open(OUT_LOG, "a") as log: log.write("".join(f"{_t.strftime('%H:%M:%SZ', _t.gmtime())} {line}\n" for line in out))
    tmp = SEEN.with_suffix(".tmp"); tmp.write_text(json.dumps(seen)); tmp.replace(SEEN)
    if out:
        print("\n".join(out))
        sys.stdout.flush()
        sys.exit(0)
    sys.exit(1)


if __name__ == "__main__":
    main()
