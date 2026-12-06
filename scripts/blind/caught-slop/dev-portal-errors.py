#!/usr/bin/env python3
"""Seconds in the last 24 h that the dev portal's pages failed, the light d12 keeps for p604 (a job's piecewise saves across
apps/api-portal/src and packages/ui/src gave the front page 500s on 12-05). Read-only: it reads `docker logs` and writes only $OUTPUT_FILE
(stdout when unset).

  dev_portal_error_seconds  over box-dev-api-portal-1's log of 24 h: the summed length of each stretch of failure lines, where a stretch
                            runs from its first line to its last with no gap over 30 s and a lone line counts 1 s. A failure line is a
                            page request answered 5xx (`[5xx] GET /path`, paths under /api/ left out, since an endpoint error is no broken
                            module) or a Vite line `Internal server error` or `Pre-transform error`, which is how a part-saved module shows.
                            The way of counting is the p604 cause count's (jobs/2026/12/06/0712-piecewise-saves-across-ui-and-portal).

A red light names its stretches in `flagged`. The duty job finds the session that saved files under those two folders up to 120 s before
each stretch (.cache/agent-writes in the app repo) and tells it apart from a box start or an endpoint fault.

With --merge it adds its metric, n and flagged rows to the JSON object $OUTPUT_FILE already holds, so d12 runs it after daily-lights.py:
  node scripts/duties/lights.mjs ... 'dev_portal_error_seconds<=0' -- sh -c 'python3 .../daily-lights.py && python3 .../dev-portal-errors.py --merge'
When docker or the container cannot be read, the value is null and n 0, so the light reads "not measured", never green.
"""
import sys as _sys0; _sys0.dont_write_bytecode = True
import json, os, re, subprocess, sys
from datetime import datetime

CONTAINER = os.environ.get("DEV_PORTAL_CONTAINER", "box-dev-api-portal-1")
SINCE = "24h"
GAP_S = 30
KEY = "dev_portal_error_seconds"
LINE = re.compile(r"^(\S+Z) (?:.*\[(5\d\d)\] (?:GET|POST|PUT|PATCH|DELETE|HEAD) (\S+)|.*(\[vite\] Internal server error|Pre-transform error).*)")


def stamp(text):
    """A docker --timestamps stamp such as 2026-12-05T09:48:59.317475925Z, as seconds."""
    return datetime.fromisoformat(text[:26].rstrip("Z") + "+00:00").timestamp()


def failures(log):
    """(seconds, line) of each failure line in a docker --timestamps log."""
    out = []
    for raw in log.splitlines():
        match = LINE.match(raw)
        if not match or (match.group(3) and match.group(3).startswith("/api/")):
            continue
        out.append((stamp(match.group(1)), raw[len(match.group(1)) + 1:][:200]))
    return out


def stretches(lines, gap=GAP_S):
    """Runs of failure lines with no gap over `gap` seconds: [{start, end, seconds, lines, first}]."""
    runs = []
    for at, text in sorted(lines):
        if runs and at - runs[-1]["end"] <= gap:
            runs[-1]["end"] = at
            runs[-1]["lines"] += 1
        else:
            runs.append({"start": at, "end": at, "lines": 1, "first": text})
    for run in runs:
        run["seconds"] = max(1, round(run["end"] - run["start"]))
    return runs


def output():
    try:
        done = subprocess.run(["docker", "logs", "--timestamps", "--since", SINCE, CONTAINER], capture_output=True, text=True, timeout=120)
    except Exception as error:
        return {"metrics": {KEY: None}, "n": {KEY: 0}, "flagged": [], "dev_portal": {"container": CONTAINER, "note": f"unreadable: {error!r}"[:200]}}
    if done.returncode != 0:
        return {"metrics": {KEY: None}, "n": {KEY: 0}, "flagged": [], "dev_portal": {"container": CONTAINER, "note": done.stderr.strip()[:200]}}
    log = done.stdout + done.stderr
    runs = stretches(failures(log))
    seconds = sum(run["seconds"] for run in runs)
    iso = lambda at: datetime.utcfromtimestamp(at).strftime("%Y-%m-%dT%H:%M:%SZ")
    rows = [{"start": iso(run["start"]), "seconds": run["seconds"], "lines": run["lines"], "first": run["first"]} for run in runs]
    flagged = [{
        "kind": "dev portal failed", "color": "red",
        "excerpt": f"{CONTAINER} failed pages for {seconds} s in {len(runs)} stretch(es) in 24 h: "
                   + "; ".join(f"{row['start']} {row['seconds']} s, {row['first'][:80]}" for row in rows[:5]),
    }] if runs else []
    return {"metrics": {KEY: seconds}, "n": {KEY: max(1, len(log.splitlines()))}, "flagged": flagged,
            "dev_portal": {"container": CONTAINER, "since": SINCE, "log_lines": len(log.splitlines()), "stretches": rows}}


def merged(before, mine):
    n_before = before.get("n")
    n = {**n_before, **mine["n"]} if isinstance(n_before, dict) else mine["n"] if n_before is None else n_before
    return {**before, "metrics": {**(before.get("metrics") or {}), **mine["metrics"]}, "n": n,
            "flagged": [*(before.get("flagged") or []), *mine["flagged"]], "dev_portal": mine["dev_portal"]}


if __name__ == "__main__":
    mine = output()
    file = os.environ.get("OUTPUT_FILE")
    before = None
    if "--merge" in sys.argv and file:
        try:
            before = json.loads(open(file).read())
        except Exception:
            before = None
    text = json.dumps(merged(before, mine) if isinstance(before, dict) else mine, indent=1)
    if file:
        open(file, "w").write(text)
    else:
        print(text)
