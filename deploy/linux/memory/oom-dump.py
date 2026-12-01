#!/usr/bin/python3 -B
"""Writes the /proc state of each process earlyoom picks, in the seconds between its first SIGTERM and its SIGKILL.

earlyoom 1.9 has no hook before a kill. Its -N script runs after the kill, and its own line logs only the scores, VmRSS
and the cmdline. On 12-01 pi-host (pid 1059181) got SIGTERM at 12:03:06Z, a second one at 12:03:16Z and SIGKILL at
12:03:26Z, at 105.9 GB. This script follows earlyoom's journal lines and, on the first "sending SIG... to process <pid>"
line for a pid, reads that pid's /proc twice, 1 s apart, and writes one file to OOM_DUMP_DIR. It only reads: it sends
no signal, attaches to nothing and limits nothing. The Komodo Stack box-root runs it as root on us-metal02
(auto-sns-agent apps/infra/box/compose.root.yml, service oom-dump). With --stdin it reads the lines from stdin instead.
"""
import datetime
import os
import re
import subprocess
import sys
import threading
import time

DUMP_DIR = os.environ.get("OOM_DUMP_DIR", "/var/log/oom-dump")
PICK = re.compile(r"sending (SIG\w+) to process (\d+) ")
STATUS_KEEP = ("Name:", "State:", "PPid:", "Uid:", "VmPeak:", "VmRSS:", "VmSwap:", "RssAnon:", "RssFile:", "RssShmem:", "Threads:",
               "voluntary_ctxt_switches:", "nonvoluntary_ctxt_switches:")
REDUMP_AFTER_S = 120


def read(path: str) -> str:
    try:
        with open(path, errors="replace") as f:
            return f.read()
    except OSError as error:
        return f"<{type(error).__name__}: {error.strerror}>"


def threads(pid: int) -> dict[str, dict[str, str]]:
    """Each thread's comm, state, utime and stime ticks, wchan and kernel stack, from /proc/<pid>/task/<tid>."""
    out = {}
    try:
        tids = sorted(os.listdir(f"/proc/{pid}/task"), key=int)
    except OSError:
        return out
    for tid in tids:
        base = f"/proc/{pid}/task/{tid}"
        stat = read(f"{base}/stat")
        fields = stat.rsplit(")", 1)[1].split() if ")" in stat else []
        out[tid] = {"comm": read(f"{base}/comm").strip(), "state": fields[0] if fields else "?",
                    "cpu": str(int(fields[11]) + int(fields[12])) if len(fields) > 12 else "?",
                    "wchan": read(f"{base}/wchan").strip(), "stack": read(f"{base}/stack")}
    return out


def fd_count(pid: int) -> str:
    try:
        return str(len(os.listdir(f"/proc/{pid}/fd")))
    except OSError as error:
        return f"<{type(error).__name__}: {error.strerror}>"


def dump(pid: int, line: str, dump_dir: str = DUMP_DIR) -> str:
    base = f"/proc/{pid}"
    at = datetime.datetime.now(datetime.timezone.utc)
    status = read(f"{base}/status")
    parts = [f"# {at.isoformat()} earlyoom: {line}",
             "## meminfo", "\n".join(row for row in read("/proc/meminfo").splitlines() if row.startswith(("MemAvailable", "SwapFree"))),
             "## cmdline", read(f"{base}/cmdline").replace("\0", " ").strip(),
             "## status", "\n".join(row for row in status.splitlines() if row.startswith(STATUS_KEEP)) or status,
             "## smaps_rollup", read(f"{base}/smaps_rollup"),
             f"## fds {fd_count(pid)}",
             f"## wchan {read(f'{base}/wchan').strip()}",
             "## stack (main thread, kernel side)", read(f"{base}/stack")]
    first = threads(pid)
    time.sleep(1)
    second = threads(pid)
    parts.append("## threads: tid comm state then->1 s later | cpu ticks in that 1 s | wchan")
    for tid, now in first.items():
        later = second.get(tid, {})
        ticks = int(later["cpu"]) - int(now["cpu"]) if later.get("cpu", "?").isdigit() and now["cpu"].isdigit() else "?"
        parts.append(f"{tid} {now['comm']} {now['state']}->{later.get('state', 'gone')} | {ticks} | {now['wchan']}")
    parts.append("## kernel stack of each thread not running")
    parts += [f"{tid} {now['comm']}\n{now['stack']}" for tid, now in first.items() if now["state"] != "R"]
    os.makedirs(dump_dir, mode=0o755, exist_ok=True)
    path = os.path.join(dump_dir, f"{at.strftime('%Y-%m-%dT%H-%M-%SZ')}-{pid}.txt")
    with open(path, "w") as f:
        f.write("\n".join(parts) + "\n")
    os.chmod(path, 0o644)
    return path


def dump_and_log(pid: int, signal: str, line: str, dump_dir: str) -> None:
    try:
        print(f"oom-dump: {signal} to {pid}, wrote {dump(pid, line, dump_dir)}", flush=True)
    except Exception as error:
        print(f"oom-dump: {pid}: {type(error).__name__}: {error}", file=sys.stderr, flush=True)


def handle(line: str, seen: dict[int, float], dump_dir: str = DUMP_DIR) -> threading.Thread | None:
    """Starts a dump of the pid that this earlyoom line names, unless that pid had one in the last REDUMP_AFTER_S."""
    found = PICK.search(line)
    if not found:
        return None
    pid = int(found.group(2))
    now = time.monotonic()
    if now - seen.get(pid, -REDUMP_AFTER_S) < REDUMP_AFTER_S:
        return None
    seen[pid] = now
    worker = threading.Thread(target=dump_and_log, args=(pid, found.group(1), line.strip(), dump_dir), daemon=True)
    worker.start()
    return worker


def main() -> None:
    if "--stdin" in sys.argv:
        lines = sys.stdin
    else:
        lines = subprocess.Popen(["journalctl", "-f", "-n", "0", "-t", "earlyoom", "-o", "cat"], stdout=subprocess.PIPE, text=True).stdout
    seen: dict[int, float] = {}
    workers = [w for w in (handle(line, seen) for line in lines) if w]
    for worker in workers:
        worker.join()


if __name__ == "__main__":
    main()
