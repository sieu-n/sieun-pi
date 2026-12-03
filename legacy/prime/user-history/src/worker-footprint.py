"""Footprint of Prime worker process trees, for the chat service's Mac usable watch (src/mac-usable-watch.ts).

Reads worker pids, one per line, on stdin. Prints one JSON object: each worker's tree (the worker and every descendant, from
proc_listchildpids) with its pid count, summed phys_footprint in bytes and the worker process's own phys_footprint (`own`) (the memory macOS counts, compressed and swapped pages
included), the host's swap use and, on macOS, its memory pressure level, and this process's own CPU seconds. On macOS it uses libproc and sysctl through ctypes;
on Linux it reads /proc, counts resident plus swapped bytes for phys_footprint and has no pressure level. Its one other process is the `aside` CLI's tab list on macOS (`aside_tabs`), so one call costs well under a second of CPU at 1,000 processes.
Each `python -m rlm.repl` kernel in a worker tree is reported with its session and root (from RLM_HARNESS_STATE_DIR), its subtree's bytes,
the kernel process's own bytes (`own`) and its largest non-Prime descendant (`kernels`), and every process that carries RLM_HARNESS_STATE_DIR but sits under no kernel and no Prime process is an
orphan of the root and session that path names (`orphans`): on 10-15 at 00:45Z a deleted job's nohup'd runner.py started a 30 GB script that way.
A shared service (`SHARED`) and every process under it belong to no tree.
Every process under ~/scratch/<session id>/ or ~/work/<job>/ that no worker tree holds and no session env names is a job's rig, summed by that dir (`job_rigs`).
On macOS each Chrome for Testing or chrome-headless-shell main process is listed with the session that started it (`test_browsers`), since no agent browser may run there.
It stops each stdio MCP server whose kernel is gone (`stray_servers`, SIGTERM, then SIGKILL after 3 s) and lists it, the one process it signals in a footprint read.
Each pm2 God Daemon is listed with its home and the processes it runs (`pm2_daemons`), so the whole-system duty flags one that runs none.
`--session <id>[,<id>...]` prints the processes those sessions' kernels left detached (`strays`), which the service stops once their job is deleted or archived (src/job-leftovers.ts); `--handles` reads
"<kernel pid> <since epoch s>" lines and prints the bash() handles those kernels started since then (`handles`), which the watch stops when the call hangs (src/hung-stop.ts); `--started <pid>`
prints a process's start time, `--owners` prints every process with the owner signals its env and cgroup carry (`owners`), which the d2 orphan
reaper reads (src/orphan-reaper.ts), and `--inside` prints the processes that run in or hold the dirs it reads on stdin, one per line (`inside`), and a
cleanup keeps a dir any of them uses and signals none of them.
"""
import ctypes
import json
import os
import re
import resource
import subprocess
import sys

# The wrapper Prime's bash() runs each handle in: `/bin/bash -c "...{\n<command>\n} 8>&- 9>&-...prime-agent-complete..."`.
HANDLE = re.compile(r"\{\n(.*?)\n\} 8>&- 9>&-\n.*prime-agent-complete", re.S)
# Prime's own processes, which the guard never names or stops: a kernel, a prime-agent binary (the daemon and its workers), pi-pool's token helper.
PRIME = re.compile(r"rlm\.repl|(^|/)prime-agent( |$)|pi-pool-token")
# Services a session once started that every tree shares, so they count toward no tree and are never stopped, with every process under them. On
# 10-15 they carried a session's RLM_HARNESS_STATE_DIR: two PM2 God Daemons (~/.pm2, and auto-sns-agent/.cache/pm2-dev with the virev-demo vite
# at 1.77 GiB, dev-guard and devstack-sync under it), Aside (/Applications/Aside.app, its helpers and the Aside Daemon) and cua-driver serve.
SHARED = re.compile(r"^PM2 v[\d.]+: God Daemon|/Aside\.app/|^Aside Daemon|(^|/)cua-driver( |$)")
if sys.platform == "darwin":
    lib = ctypes.CDLL("/usr/lib/libproc.dylib")
    libc = ctypes.CDLL("/usr/lib/libc.dylib")
    RUSAGE_INFO_V4 = 4

    class RusageInfo(ctypes.Structure):
        _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [(name, ctypes.c_uint64) for name in (
            "user_time", "system_time", "pkg_idle_wkups", "interrupt_wkups", "pageins", "wired_size", "resident_size", "phys_footprint")] + [
            ("rest", ctypes.c_uint64 * 64)]

    class SwapUsage(ctypes.Structure):
        _fields_ = [("total", ctypes.c_uint64), ("avail", ctypes.c_uint64), ("used", ctypes.c_uint64), ("pagesize", ctypes.c_uint32), ("encrypted", ctypes.c_uint32)]

    def footprint(pid, info=RusageInfo()):
        """phys_footprint in bytes of a process, or None when it is gone."""
        if lib.proc_pid_rusage(pid, RUSAGE_INFO_V4, ctypes.byref(info)) != 0:
            return None
        return info.phys_footprint

    def cpu_of(pid):
        """None: the hung call marks (src/hung-calls.ts) read CPU on Linux only."""
        return None

    def children(pid, buffer=(ctypes.c_int * 4096)()):
        count = lib.proc_listchildpids(pid, buffer, ctypes.sizeof(buffer))
        return list(buffer[:count]) if count > 0 else []

    def allpids(buffer=(ctypes.c_int * 16384)()):
        count = lib.proc_listallpids(buffer, ctypes.sizeof(buffer))
        return [pid for pid in buffer[:count] if pid > 0] if count > 0 else []

    def sysctl(name, value):
        size = ctypes.c_size_t(ctypes.sizeof(value))
        return value if libc.sysctlbyname(name.encode(), ctypes.byref(value), ctypes.byref(size), None, 0) == 0 else None

    CTL_KERN, KERN_PROCARGS2, PROC_PIDTBSDINFO = 1, 49, 3
    ARGS = ctypes.create_string_buffer(1 << 18)

    def procargs(pid):
        """(argv, env) of a process from KERN_PROCARGS2, or None when it is gone or not readable."""
        size = ctypes.c_size_t(ctypes.sizeof(ARGS))
        mib = (ctypes.c_int * 3)(CTL_KERN, KERN_PROCARGS2, pid)
        if libc.sysctl(mib, 3, ARGS, ctypes.byref(size), None, 0) != 0 or size.value < 4:
            return None
        raw = ARGS.raw[:size.value]
        argc = int.from_bytes(raw[:4], "little")
        parts = [part.decode("utf-8", "replace") for part in raw[4:].split(b"\0") if part]
        return parts[1:1 + argc], parts[1 + argc:]

    PROC_PIDVNODEPATHINFO, VNODE_PATH_AT, VNODE_PATHINFO_SIZE = 9, 152, 2352

    def cwd_of(pid, info=ctypes.create_string_buffer(VNODE_PATHINFO_SIZE)):
        """A process's working directory from proc_vnodepathinfo (its pvi_cdir path after the 152-byte vnode_info), or None when unreadable."""
        if lib.proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, ctypes.c_uint64(0), info, VNODE_PATHINFO_SIZE) != VNODE_PATHINFO_SIZE:
            return None
        return info.raw[VNODE_PATH_AT:VNODE_PATH_AT + 1024].split(b"\0", 1)[0].decode("utf-8", "replace") or None

    def bsdinfo(pid, info=ctypes.create_string_buffer(136)):
        """(ppid, pgid, start time in epoch seconds) from proc_bsdinfo, or None when the process is gone."""
        if lib.proc_pidinfo(pid, PROC_PIDTBSDINFO, ctypes.c_uint64(0), info, 136) != 136:
            return None
        raw = info.raw
        return int.from_bytes(raw[16:20], "little"), int.from_bytes(raw[100:104], "little"), int.from_bytes(raw[120:128], "little")

    def swap_used():
        """Swap in use in bytes, or None."""
        swap = sysctl("vm.swapusage", SwapUsage())
        return swap.used if swap else None

    def pressure_level():
        """The kernel's memory pressure level (1 normal, 2 warn, 4 critical), or None."""
        pressure = sysctl("kern.memorystatus_vm_pressure_level", ctypes.c_int())
        return pressure.value if pressure else None
else:
    PROC = "/proc"
    TICKS = os.sysconf("SC_CLK_TCK")
    with open(f"{PROC}/stat") as file:
        BOOT = next(int(line.split()[1]) for line in file if line.startswith("btime "))

    def stat(pid):
        """The fields of /proc/<pid>/stat after the command name, or None when the process is gone."""
        try:
            with open(f"{PROC}/{pid}/stat", "rb") as file:
                return file.read().rsplit(b")", 1)[1].split()
        except (OSError, IndexError):
            return None

    def cpu_of(pid):
        """(own, reaped) CPU seconds of a process from /proc/<pid>/stat (utime plus stime, and cutime plus cstime of the children it reaped), or None."""
        fields = stat(pid)
        if fields is None:
            return None
        return (int(fields[11]) + int(fields[12])) / TICKS, (int(fields[13]) + int(fields[14])) / TICKS

    def footprint(pid):
        """Resident plus swapped bytes, the nearest Linux count to phys_footprint, of a process, or None when it is gone."""
        try:
            with open(f"{PROC}/{pid}/status") as file:
                return sum(int(line.split()[1]) for line in file if line.startswith(("VmRSS:", "VmSwap:"))) * 1024
        except OSError:
            return None

    def children(pid):
        found = []
        try:
            tasks = os.listdir(f"{PROC}/{pid}/task")
        except OSError:
            return found
        for task in tasks:
            try:
                with open(f"{PROC}/{pid}/task/{task}/children") as file:
                    found += [int(child) for child in file.read().split()]
            except OSError:
                pass
        return found

    def allpids():
        return [int(name) for name in os.listdir(PROC) if name.isdigit()]

    UID = os.getuid()

    def procargs(pid):
        """(argv, env) of a process from /proc/<pid>/cmdline and environ, or None when it is gone or not readable. Another user's process is
        skipped before any read, since its environ is unreadable: each cmdline or environ read waits on that process's memory map lock, and
        a box at load 400 to 520 holds about 1,900 such processes beside our own 850 (us-metal02, 12-03)."""
        try:
            if UID and os.stat(f"{PROC}/{pid}").st_uid != UID:
                return None
            with open(f"{PROC}/{pid}/cmdline", "rb") as file:
                argv = file.read()
            with open(f"{PROC}/{pid}/environ", "rb") as file:
                env = file.read()
        except OSError:
            return None
        return nul_split(argv), nul_split(env)

    def nul_split(raw):
        """The NUL-separated parts of `raw`, decoded in one call: a NUL is never inside a UTF-8 sequence, so this reads as a decode per part did."""
        return [part for part in raw.decode("utf-8", "replace").split("\0") if part]

    def cwd_of(pid):
        """A process's working directory from /proc/<pid>/cwd, or None when unreadable."""
        try:
            return os.readlink(f"{PROC}/{pid}/cwd")
        except OSError:
            return None

    def bsdinfo(pid):
        """(ppid, pgid, start time in epoch seconds) from /proc/<pid>/stat, or None when the process is gone."""
        fields = stat(pid)
        return None if fields is None else (int(fields[1]), int(fields[2]), BOOT + int(fields[19]) // TICKS)

    def swap_used():
        """Swap in use in bytes, from /proc/meminfo."""
        with open(f"{PROC}/meminfo") as file:
            kb = {key: int(value.split()[0]) for key, value in (line.split(":", 1) for line in file) if key in ("SwapTotal", "SwapFree")}
        return (kb["SwapTotal"] - kb["SwapFree"]) * 1024

    def pressure_level():
        """None: Linux has no counterpart of macOS's memory pressure level."""
        return None


def started(pid):
    """The process's start time in epoch seconds (`bsdinfo`), or None."""
    info = bsdinfo(pid)
    return None if info is None else info[2]


def harness(env):
    """(root, session) from RLM_HARNESS_STATE_DIR: ~/.prime/agent/session-artifacts/<root>/.../<session>/harness, or <root>/harness for a root's own kernel."""
    state = next((entry[22:] for entry in env if entry.startswith("RLM_HARNESS_STATE_DIR=")), "").rstrip("/")
    parts = state.split("/")
    if len(parts) < 2 or parts[-1] != "harness" or "/session-artifacts/" not in state:
        return None
    return state.split("/session-artifacts/", 1)[1].split("/", 1)[0], parts[-2]


def command(args):
    text = " ".join(args[0]) if args else ""
    handle = HANDLE.search(text)
    return (handle.group(1) if handle else text)[:200]


def kernel_of(pid, args):
    """(root, session) of a `python -m rlm.repl` kernel, ("", "") when its env names none, or None when `pid` is no kernel."""
    if not args or "rlm.repl" not in " ".join(args[0]):
        return None
    return harness(args[1]) or ("", "")


def tree(root, kernels, seen):
    pids, stack, own = [], [(root, None)], 0
    while stack:
        pid, kernel = stack.pop()
        if pid in seen:
            continue
        seen.add(pid)
        bytes_ = footprint(pid)
        if bytes_ is None:
            continue
        pids.append(bytes_)
        if pid == root:
            own = bytes_
        if kernel is None and pid != root:
            owner = kernel_of(pid, procargs(pid))
            if owner is not None:
                kernel = {"pid": pid, "root": owner[0], "session": owner[1], "pids": 0, "bytes": 0, "own": bytes_, "biggest": None}
                used = cpu_of(pid)
                if used is not None:
                    kernel["cpu_s"], kernel["work_cpu_s"] = used[0], used[1]
                kernels.append(kernel)
        elif kernel:
            args = procargs(pid)
            text = " ".join(args[0]) if args else ""
            if SHARED.search(text):
                stack.extend((child, False) for child in children(pid))
                continue
            used = cpu_of(pid) if "work_cpu_s" in kernel else None
            if used is not None:
                kernel["work_cpu_s"] += used[0] + used[1]
            if not PRIME.search(text) and (kernel["biggest"] is None or bytes_ > kernel["biggest"]["bytes"]):
                kernel["biggest"] = {"pid": pid, "bytes": bytes_, "started": started(pid), "command": command(args)}
        if kernel:
            kernel["pids"] += 1
            kernel["bytes"] += bytes_
        stack.extend((child, kernel) for child in children(pid))
    return {"pids": len(pids), "bytes": sum(pids), "own": own}


def scan():
    """Every readable process: pid -> (ppid, pgid, start, argv and env or None)."""
    table = {}
    for pid in allpids():
        info = bsdinfo(pid)
        if info is not None:
            table[pid] = info + (procargs(pid),)
    return table


def detached(table, pid, inside=frozenset()):
    """Whether no ancestor of `pid` is a Prime process (a kernel, a worker, the daemon) or one of `inside`."""
    hops, parent = 0, table[pid][0]
    while parent > 1 and hops < 64:
        entry = table.get(parent)
        if parent in inside or entry is None or (entry[3] and PRIME.search(" ".join(entry[3][0]))):
            return False
        parent, hops = entry[0], hops + 1
    return True


def shared(table, pid):
    """Whether `pid` or an ancestor is a shared service (`SHARED`)."""
    hops = 0
    while pid > 1 and hops < 64:
        entry = table.get(pid)
        if entry is None:
            return False
        if entry[3] and SHARED.search(" ".join(entry[3][0])):
            return True
        pid, hops = entry[0], hops + 1
    return False


def tagged(table):
    """Each process with RLM_HARNESS_STATE_DIR that is no Prime process: pid -> (root, session)."""
    found = {}
    for pid, (_, _, _, args) in table.items():
        if args and not PRIME.search(" ".join(args[0])):
            owner = harness(args[1])
            if owner:
                found[pid] = owner
    return found


def process(table, pid, extra):
    bytes_ = footprint(pid)
    return None if bytes_ is None else {"pid": pid, "bytes": bytes_, "started": table[pid][2], "command": command(table[pid][3]), **extra}


def orphans(table, inside):
    """Processes with RLM_HARNESS_STATE_DIR under no kernel, no Prime process and none of the measured worker trees, with the root and session it names."""
    found = (process(table, pid, {"root": root, "session": session}) for pid, (root, session) in tagged(table).items()
             if pid not in inside and detached(table, pid, inside) and not shared(table, pid))
    return [entry for entry in found if entry]


# A job's rig dirs (config/AGENTS.md): every scratch tree goes under ~/scratch/<session id>/, and reports and helpers under ~/work/<job>/.
HOME = os.path.expanduser("~")
RIG_DIR = re.compile(r"(?:^|[=:\s,\"'])" + re.escape(HOME) + r"/(scratch|work)/([^/\s:,\"']+)")


SESSION_TAG = re.compile(r"^LC_PRIME_SESSION=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})@")


def rig_dir(text):
    """`scratch/<id>` or `work/<job>` for the first rig dir a path or command line names, or None."""
    match = RIG_DIR.search(text or "")
    return f"{match.group(1)}/{match.group(2)}" if match else None


# The owner's own GUI apps: an executable inside an .app bundle in /Applications or ~/Applications, run without --headless. On 12-01 at about
# 06:02Z the Mac's TablePlus (pid 32835, up since 11-24) read as a 0.34 GB rig of session 36846f8e, which had launched it over ssh, so its env
# still carried that session's LC_PRIME_SESSION. Neither that tag nor a tagged parent makes such an app a job's; only a rig dir its command
# line names does. A headless Chrome a job starts from /Applications, and every helper under it, stays the job's.
APP_BUNDLE = re.compile(r"^(?:/Applications|" + re.escape(HOME) + r"/Applications)/[^/]+\.app/")


def app_bundle(args):
    """Whether a process's executable sits inside an .app bundle in /Applications or ~/Applications."""
    return bool(args and args[0] and APP_BUNDLE.match(args[0][0]))


def owner_app(args):
    """Whether a process is one of the owner's GUI apps: an app bundle's executable run without --headless."""
    return app_bundle(args) and not any(arg.startswith("--headless") for arg in args[0])


def tag_rig(env):
    """`scratch/<session id>` for the session the LC_PRIME_SESSION tag in `env` names (kernel-own.py sets it in every kernel, and ssh carries it
    with the other LC_* variables), or None."""
    match = next((m for m in map(SESSION_TAG.match, env or ()) if m), None)
    return f"scratch/{match.group(1)}" if match else None


def job_rigs(table, seen):
    """The processes jobs started under a rig dir that no worker tree in `seen` holds and that carry no session env, by dir: a process runs
    there (its cwd) or its command names a path there, and its descendants count with it. A Mac job that starts a run over ssh from another
    box leaves no RLM_SESSION_DIR in it, so the pressure feed names it by its script: from 14:48Z to 14:57Z on 11-03 Crawler VP's
    small model classify job held 30.81 GB of the Mac as other:run_mps_bench.sh under ~/scratch/01a1a15b-.../ and d7 booked 11 unusable
    minutes to the owner. A process with no rig dir whose LC_PRIME_SESSION names the session that started it over ssh counts under that
    session's scratch dir: at 11:12:30Z on 11-08 a us-metal02 job's whole virev-demo check, run on the Mac in its checkout with
    `ssh mac '... nohup sh -c ...'`, held 5.17 GB as other:bash and d1 named no job. Each dir carries its pid count, summed footprint and
    largest process. One of the owner's GUI apps (`owner_app`) and the processes under it count only when its command line names a rig dir.
    """
    def free(pid):
        args = table[pid][3]
        return bool(args) and pid not in seen and pid != os.getpid() and not PRIME.search(" ".join(args[0])) and \
            not any(entry.startswith(("RLM_HARNESS_STATE_DIR=", "RLM_SESSION_DIR=")) for entry in args[1])
    own = {}
    for pid in table:
        if free(pid):
            args = table[pid][3]
            found = rig_dir(" ".join(args[0])) if owner_app(args) else \
                rig_dir((cwd_of(pid) or "") + "/") or rig_dir(" ".join(args[0])) or tag_rig(args[1])
            if found:
                own[pid] = found

    def rig_of(pid):
        hops = 0
        while pid > 1 and hops < 64 and pid in table:
            if pid in own:
                return own[pid]
            parent = table[pid][0]
            if owner_app(table[pid][3]) and not app_bundle(table.get(parent, (0, 0, 0, None))[3]):
                return None
            pid, hops = parent, hops + 1
        return None
    rigs = {}
    for pid in table:
        dir_ = rig_of(pid) if free(pid) and not shared(table, pid) else None
        bytes_ = footprint(pid) if dir_ else None
        if bytes_ is None:
            continue
        rig = rigs.setdefault(dir_, {"dir": dir_, "pids": 0, "bytes": 0, "biggest": None})
        rig["pids"] += 1
        rig["bytes"] += bytes_
        if rig["biggest"] is None or bytes_ > rig["biggest"]["bytes"]:
            rig["biggest"] = {"pid": pid, "bytes": bytes_, "started": table[pid][2], "command": command(table[pid][3])}
    return sorted(rigs.values(), key=lambda rig: -rig["bytes"])


def agent_groups():
    """The cgroups agent commands run in on Linux, as (name, pids) pairs: each scope of the user manager's app.slice (prime-agent-tools.scope, where
    cpu-protect.py moves what the Prime workers start, a pi-host kernel's pi-rlm-kernel-*.scope and a `systemd-run --scope` run), the Prime
    daemon's unit, which holds a new command up to 2 s before the move, and its core scope in agents.slice. FOOTPRINT_AGENT_CGROUPS, a
    colon-separated list of cgroup dirs, replaces them for a test. None on macOS or on a box with no user manager, where every process is read."""
    if sys.platform == "darwin":
        return None
    named = os.environ.get("FOOTPRINT_AGENT_CGROUPS")
    if named is not None:
        dirs = [path for path in named.split(":") if path]
    else:
        uid = os.getuid()
        apps = f"/sys/fs/cgroup/user.slice/user-{uid}.slice/user@{uid}.service/app.slice"
        try:
            dirs = [os.path.join(apps, name) for name in sorted(os.listdir(apps)) if name.endswith(".scope") or name == "prime-agent-daemon.service"]
        except OSError:
            return None
        dirs.append("/sys/fs/cgroup/agents.slice/prime-agent-daemon-core.scope")
    groups = []
    for path in dirs:
        try:
            with open(os.path.join(path, "cgroup.procs")) as file:
                groups.append((os.path.basename(path), [int(line) for line in file.read().split()]))
        except (OSError, ValueError):
            pass
    return groups


def strays(sessions, emit=lambda entry: None):
    """The processes the kernels of `sessions` left detached: its RLM_HARNESS_STATE_DIR names one of them, or it sits in one of their kernels'
    process groups, and no kernel or Prime process is above it. Each one goes to `emit` as soon as it is found, so a caller that kills a slow
    call still has the ones before. On Linux only the processes of `agent_groups` are read, with their ancestors for the Prime and shared checks,
    and of a pi-rlm-kernel scope only when its name starts with the first 8 characters of one of `sessions`. The scan of every
    process it replaces read about 2,600 processes and took 7 to 30 s a call at load 400 to 520 on us-metal02 on 12-03, and in the stall of 12-02
    at 07Z five sweep calls passed their 30 s kill and stopped nothing."""
    table = {}

    def load(pid):
        if pid not in table:
            info = bsdinfo(pid)
            if info is None:
                return None
            table[pid] = info + (procargs(pid),)
        return table[pid]

    def climb(pid):
        hops, parent = 0, table[pid][0]
        while parent > 1 and hops < 64 and load(parent) is not None:
            parent, hops = table[parent][0], hops + 1

    groups = agent_groups()
    prefixes = {session[:8] for session in sessions}
    candidates = []
    for name, pids in groups if groups is not None else [("", allpids())]:
        # A pi-host kernel's scope is named for its session: pi-rlm-kernel-<first 8 of the session id>-<stamp>-<suffix>.scope.
        if name.startswith("pi-rlm-kernel-") and name[len("pi-rlm-kernel-"):].split("-", 1)[0] not in prefixes:
            continue
        candidates += pids
    found, kernels = [], set()

    def take(pid):
        if any(entry["pid"] == pid for entry in found):
            return
        entry = process(table, pid, {})
        if entry:
            found.append(entry)
            emit(entry)

    for pid in candidates:
        entry = load(pid)
        if entry is None or not entry[3] or pid == os.getpid():
            continue
        climb(pid)
        if (kernel := kernel_of(pid, entry[3])) and kernel[1] in sessions:
            kernels.add(pid)
        if not PRIME.search(" ".join(entry[3][0])) and (harness(entry[3][1]) or ("", ""))[1] in sessions and detached(table, pid) and not shared(table, pid):
            take(pid)
    pgids = {table[pid][1] for pid in kernels}
    for pid in candidates:
        entry = table.get(pid)
        if entry and entry[3] and entry[1] in pgids and not PRIME.search(" ".join(entry[3][0])) and detached(table, pid) and not shared(table, pid):
            take(pid)
    return found


def env_value(env, name):
    prefix = name + "="
    return next((entry[len(prefix):] for entry in env if entry.startswith(prefix)), None)


def linux_link(pid, name):
    try:
        return os.readlink(f"/proc/{pid}/{name}")
    except OSError:
        return None


def cgroup_of(pid):
    try:
        with open(f"/proc/{pid}/cgroup") as file:
            return file.read().strip().split("::", 1)[-1]
    except OSError:
        return None


def owners(table):
    """Every process with the facts that tie it to a session: RLM_SESSION_DIR, the session RLM_HARNESS_STATE_DIR names, LC_PRIME_SESSION (a
    kernel's session id, which ssh sends to the box as one of its LC_* variables), the address of SSH_CONNECTION, its cgroup and cwd, and
    whether it is a Prime process or a shared service. Chrome overwrites its own environ with its title, so it carries none of them."""
    found = []
    for pid, (ppid, _, start, args) in table.items():
        if pid == os.getpid() or not args:
            continue
        env = args[1]
        ssh = env_value(env, "SSH_CONNECTION")
        text = " ".join(args[0])
        found.append({"pid": pid, "ppid": ppid, "started": start, "bytes": footprint(pid), "command": command(args),
                      "sessionDir": env_value(env, "RLM_SESSION_DIR"), "harnessSession": (harness(env) or ("", ""))[1] or None,
                      "lcSession": env_value(env, "LC_PRIME_SESSION"), "ownerUnit": env_value(env, "PRIME_OWNER_UNIT"), "sshFrom": ssh.split()[0] if ssh else None,
                      "lcJob": env_value(env, "LC_PRIME_JOB"), "outlivesJob": bool(env_value(env, "UNIT_OUTLIVES_JOB")),
                      "prime": bool(PRIME.search(text)), "shared": bool(SHARED.search(text)), "cgroup": cgroup_of(pid), "cwd": linux_link(pid, "cwd")})
    return found


def handles(table, wanted):
    """The Prime bash() handles each hung call started (src/hung-stop.ts): every shell a kernel of `wanted` ((kernel pid, since in epoch seconds)
    pairs) started at or after `since`, with the pids of the shell and of every descendant that is no Prime process or shared service, the shell first.
    A handle started before `since` belongs to an earlier cell and is left out. `since` is floored to the second, as the start times are."""
    kids = {}
    for pid, (ppid, _, _, _) in table.items():
        kids.setdefault(ppid, []).append(pid)
    found = []
    for kernel, since in wanted:
        if kernel not in table or kernel_of(kernel, table[kernel][3]) is None:
            continue
        for shell in kids.get(kernel, ()):
            _, _, start, args = table[shell]
            if not args or start is None or start < since or not HANDLE.search(" ".join(args[0])):
                continue
            pids, stack = [shell], list(kids.get(shell, ()))
            while stack:
                pid = stack.pop()
                text = " ".join(table[pid][3][0]) if table[pid][3] else ""
                if PRIME.search(text) or SHARED.search(text):
                    continue
                pids.append(pid)
                stack.extend(kids.get(pid, ()))
            found.append({"kernel": kernel, "pid": shell, "started": start, "command": command(args), "pids": pids})
    return found


def held_paths(pid, parents):
    """(executable, and the cwd, open files and mapped files that lie under one of `parents`) of a process from Linux /proc; (None, []) on macOS,
    where only its arguments and environment are read. A process keeps a file it mapped after it closes the fd, such as a native addon in a
    node_modules tree. The maps text is searched for the parents as bytes and split into lines only when one is there: parsing every line of
    every process (21 MB from 840 processes) was half of an `--inside` call's CPU, and at load 400 to 520 on 12-03 such a call took 7 to 30 s."""
    if sys.platform == "darwin":
        return None, []
    prefixes = tuple(parent + "/" for parent in parents)
    def link(name):
        try:
            return os.readlink(f"{PROC}/{pid}/{name}")
        except OSError:
            return None
    try:
        fds = os.listdir(f"{PROC}/{pid}/fd")
    except OSError:
        fds = []
    held = [link("cwd")] + [link(f"fd/{fd}") for fd in fds]
    try:
        with open(f"{PROC}/{pid}/maps", "rb") as handle:
            raw = handle.read()
        if any(prefix.encode() in raw for prefix in prefixes):
            held += {fields[5] for fields in (line.split(None, 5) for line in raw.decode("utf-8", "replace").splitlines()) if len(fields) == 6 and fields[5].startswith(prefixes)}
    except OSError:
        pass
    return link("exe"), [path for path in held if path and path.startswith(prefixes)]


def inside(table, dirs):
    """Each process that runs in or holds one of `dirs`: its executable, cwd or an open file lies there, or an argument or environment value names
    a path there (a rig's `HOME=/tmp/p8iso-X/home`, `iso-run.py --root /tmp/p8iso-X`). Each carries the dir, the session its RLM_HARNESS_STATE_DIR
    names (none for a process of the rig itself), whether it is a Prime process outside the rig (a kernel, a worker, the real daemon) and whether
    it is a shared service. One pass over each process's paths, so 1,000 dirs cost what one does."""
    wanted = set(dirs)
    parents = sorted({os.path.dirname(path) for path in wanted}, key=len, reverse=True)
    named = re.compile(r"(?:^|[=:\s,\"'])(" + "|".join(re.escape(parent) for parent in parents) + r")/([^/\s:,\"']+)") if parents else None

    def dir_of(path):
        """The dir of `dirs` a path lies in, or None."""
        for parent in parents:
            if path and path.startswith(parent + "/"):
                top = parent + "/" + path[len(parent) + 1:].split("/", 1)[0]
                return top if top in wanted else None
        return None

    found = []
    for pid, (_, _, _, args) in table.items():
        if pid == os.getpid() or not args or named is None:
            continue
        exe, held = held_paths(pid, parents)
        # A process of the rig itself: it runs from the dir, or its home or harness state lies there (an isolated Prime and its kernels).
        own = {dir_of(exe)} - {None}
        hits = {dir_of(path) for path in held}
        # Its arguments and environment are parsed only when one of them names a parent, as about 1 process in 40 does.
        text = "\0".join(args[0] + args[1])
        if any(parent in text for parent in parents):
            env = dict(entry.split("=", 1) for entry in args[1] if "=" in entry)
            own |= {dir_of(args[0][0] if args[0] else None), dir_of(env.get("HOME")), dir_of(env.get("RLM_HARNESS_STATE_DIR"))} - {None}
            hits |= {match.group(1) + "/" + match.group(2) for text in args[0] + list(env.values()) for match in named.finditer(text)}
        hits |= own
        for path in sorted(hits & wanted):
            rig = path in own
            entry = process(table, pid, {"dir": path, "session": None if rig else (harness(args[1]) or (None, None))[1],
                                         "prime": bool(PRIME.search(" ".join(args[0]))) and not rig, "shared": shared(table, pid)})
            if entry:
                found.append(entry)
    return found


# The browsers Playwright and Puppeteer download, which no agent work starts on the Mac (skills/aside-browser/SKILL.md, c103): at 16:35Z on
# 10-19 a job's headless Playwright rig in ~/scratch/teams-green ran one there with 11 helper processes.
TEST_BROWSER = re.compile(r"/Google Chrome for Testing\.app/Contents/MacOS/Google Chrome for Testing$|/chrome-headless-shell$")


def test_browsers(table):
    """Each Chrome for Testing or chrome-headless-shell main process on macOS, with the root and session its RLM_HARNESS_STATE_DIR names ("" when
    none, as for a duty walk over ssh); [] on Linux, where agents run the box's own Chrome by design. None is exempt, since no duty runs a
    headless browser on the Mac since 10-27 (c177)."""
    if sys.platform != "darwin":
        return []
    found = (process(table, pid, dict(zip(("root", "session"), harness(args[1]) or ("", ""))))
             for pid, (_, _, _, args) in table.items() if args and args[0] and TEST_BROWSER.search(args[0][0]) and not any(arg.startswith("--type=") for arg in args[0]))
    return [entry for entry in found if entry]


# A stdio MCP server a kernel starts for its `mcp` calls (Prime's settings.json mcpServers): `aside mcp`, cua-guard.ts and the `cua-driver mcp`
# it wraps. Its parent is its only client, so once the parent is gone it serves nobody.
def stdio_server(argv):
    if not argv:
        return False
    name = os.path.basename(argv[0])
    return (name in ("aside", "cua-driver") and argv[1:2] == ["mcp"]) or any(arg.endswith("/cua-guard.ts") for arg in argv[1:3])


# What adopts a process whose parent exited: launchd or init (pid 1), or on Linux the user's systemd, a child subreaper.
SUBREAPER = re.compile(r"(^|/)systemd --user$")


def argv_of(table, pid):
    """A process's argv from the scan, or on Linux from /proc/<pid>/cmdline alone, since the user's systemd keeps its environ unreadable."""
    entry = table.get(pid)
    if entry and entry[3]:
        return entry[3][0]
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as file:
            return [part.decode("utf-8", "replace") for part in file.read().split(b"\0") if part]
    except OSError:
        return []


def stray_servers(table):
    """Each stdio MCP server (`stdio_server`) whose parent exited, so init or the user's systemd adopted it. At 07:30 KST on 10-28 the Mac held one
    `aside mcp` 5 days after its kernel was gone, at 42 MB: its own orphan check and its exit at stdin end had not fired. Aside is not our code."""
    found = []
    for pid, (ppid, _, _, args) in table.items():
        if not args or not stdio_server(args[0]):
            continue
        if ppid <= 1 or SUBREAPER.search(" ".join(argv_of(table, ppid))):
            entry = process(table, pid, {"ppid": ppid})
            if entry:
                found.append(entry)
    return found


def reap(found, kill=os.kill, start=started, wait=3.0, sleep=None):
    """SIGTERMs each stray server, then SIGKILLs the ones still running with the same start time after `wait` seconds. Returns the entries
    with the signal that ended each (`signal`). A stdio server with no client has no work to lose."""
    import time
    sleep = sleep or time.sleep
    for entry in found:
        try:
            kill(entry["pid"], 15)
            entry["signal"] = "SIGTERM"
        except OSError:
            entry["signal"] = None
    left = [entry for entry in found if entry["signal"]]
    waited = 0.0
    while left and waited < wait:
        sleep(0.1)
        waited += 0.1
        left = [entry for entry in left if start(entry["pid"]) == entry["started"]]
    for entry in left:
        try:
            kill(entry["pid"], 9)
            entry["signal"] = "SIGKILL"
        except OSError:
            pass
    return found


# A pm2 God Daemon's title names its home, and any pm2 command starts an empty one in the home it reads when none runs there. On 10-22 a job's
# `PM2_HOME=~/.pm2 npx pm2 jlist` left one in ~/.pm2, and on 10-26 a raw `PM2_HOME=.cache/pm2-dev pm2 ...` run from apps/virev-demo left one in
# that app's own .cache/pm2-dev; each held 50 MB on the Mac for days with no app. On macOS the title is argv[0] and the rest of argv reads as
# the daemon's env strings, so only argv[0] is matched.
GOD_DAEMON = re.compile(r"^PM2 v[\d.]+: God Daemon \((.*)\)$")


def pm2_daemons(table):
    """Each pm2 God Daemon with the home its title names, the processes it runs (`apps`, its direct children) and the root and session its env names."""
    runs = {}
    for ppid, _, _, _ in table.values():
        runs[ppid] = runs.get(ppid, 0) + 1
    found = (process(table, pid, {"home": match.group(1), "apps": runs.get(pid, 0), **dict(zip(("root", "session"), harness(args[1]) or ("", "")))})
             for pid, (_, _, _, args) in table.items() if args and args[0] and (match := GOD_DAEMON.match(args[0][0].strip())))
    return [entry for entry in found if entry]


# The owner's Aside on the Mac holds the tabs agents open through aside_browser beside his own, and the pressure feed sums both into one
# browser:aside owner. From 19:05Z to 19:17Z on 10-29 Aside grew from 5.2 to 10.2 GB while 15 of its 17 tabs were live 5180 jobs', and d7 put 7 of
# the 8 kernel_task minutes on the owner's side. aside_browser writes one owner record a session in ASIDE_OWNERS, each with the targetIds it opened.
ASIDE = os.path.expanduser("~/.local/bin/aside")
ASIDE_OWNERS = os.environ.get("ASIDE_BROWSER_STATE") or os.path.expanduser("~/.local/state/aside-browser/owners")
LIST_TABS = "console.log(JSON.stringify((await listBrowserTabs()).map(t => t.targetId)))"


def open_tabs():
    """The targetIds of every open Aside tab, or None when Aside does not answer. The read took 0.25 s at 19:45Z on 10-29; the 10 s cut keeps
    the helper inside the relay's 30 s kill, since Aside's own REPL limit is 120 s."""
    try:
        out = subprocess.run([ASIDE, "repl", LIST_TABS], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.TimeoutExpired):
        return None
    for line in out.splitlines():
        if line.startswith("["):
            try:
                return {str(tab) for tab in json.loads(line)}
            except ValueError:
                return None
    return None


def aside_tabs(owners=ASIDE_OWNERS, live=open_tabs, platform=sys.platform):
    """On macOS, how many open Aside tabs agent sessions opened (`agent`, by their owner records) and how many are open (`all`); None elsewhere
    or when Aside does not answer. A record's tab that is already closed counts for nobody."""
    if platform != "darwin":
        return None
    tabs = live()
    if tabs is None:
        return None
    agent = set()
    for name in os.listdir(owners) if os.path.isdir(owners) else []:
        if not name.endswith(".json"):
            continue
        try:
            with open(os.path.join(owners, name), encoding="utf-8") as file:
                record = json.load(file)
        except (OSError, ValueError):
            continue
        if isinstance(record, dict) and isinstance(record.get("tabs"), dict):
            agent.update(str(tab) for tab in record["tabs"])
    return {"agent": len(agent & tabs), "all": len(tabs)}


def cpu():
    usage = resource.getrusage(resource.RUSAGE_SELF)
    return round(usage.ru_utime + usage.ru_stime, 3)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--started":
        print(json.dumps(started(int(sys.argv[2]))))
        sys.exit(0)
    if len(sys.argv) == 2 and sys.argv[1] == "--inside":
        print(json.dumps({"inside": inside(scan(), [line.strip() for line in sys.stdin if line.strip().startswith("/")]), "cpu_s": cpu()}))
        sys.exit(0)
    if len(sys.argv) == 2 and sys.argv[1] == "--handles":
        wanted = [(int(kernel), int(since)) for kernel, since in (line.split() for line in sys.stdin if len(line.split()) == 2)]
        print(json.dumps({"handles": handles(scan(), wanted), "cpu_s": cpu()}))
        sys.exit(0)
    if len(sys.argv) == 2 and sys.argv[1] == "--owners":
        print(json.dumps({"processes": owners(scan()), "cpu_s": cpu()}))
        sys.exit(0)
    if len(sys.argv) == 3 and sys.argv[1] == "--session":
        # One line per stray as it is found, then all of them with the CPU used: a caller that kills a slow call reads the lines before.
        found = strays(set(sys.argv[2].split(",")), lambda entry: print(json.dumps({"stray": entry}), flush=True))
        print(json.dumps({"strays": found, "cpu_s": cpu()}))
        sys.exit(0)
    kernels, seen = [], set()
    workers = {line.strip(): tree(int(line), kernels, seen) for line in sys.stdin if line.strip().isdigit()}
    table = scan()
    print(json.dumps({"workers": workers, "kernels": kernels, "orphans": orphans(table, seen), "job_rigs": job_rigs(table, seen), "test_browsers": test_browsers(table),
                      "stray_servers": reap(stray_servers(table)), "pm2_daemons": pm2_daemons(table), "aside_tabs": aside_tabs(), "swap_used_bytes": swap_used(), "pressure_level": pressure_level(), "cpu_s": cpu()}))
