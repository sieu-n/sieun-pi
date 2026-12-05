import importlib.util
import os
import re
import shlex
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MEM = ROOT / "deploy/linux/memory"
spec = importlib.util.spec_from_file_location("oom_protect", MEM / "oom-protect.py")
oom = importlib.util.module_from_spec(spec)
spec.loader.exec_module(oom)


def earlyoom_args() -> list[str]:
    line = next(l for l in (MEM / "earlyoom.default").read_text().splitlines() if l.startswith("EARLYOOM_ARGS="))
    return shlex.split(shlex.split(line.split("=", 1)[1])[0])


class OomProtectPlan(unittest.TestCase):
    def test_core_mains_get_minus_900_workers_minus_500_and_children_go_back_to_200(self):
        units = {
            "prime-agent-daemon.service": {10: "prime-agent", 11: "prime-agent", 12: "python3", 13: "bash"},
            "sieun-pi-chat.service": {20: "node-MainThread", 21: "node-MainThread"},
            "pi-pool-serve.service": {30: "python3"},
            "pi-pool-hookd.service": {40: "python3", 41: "python3"},
        }
        mains = {"prime-agent-daemon.service": 10, "sieun-pi-chat.service": 20, "pi-pool-serve.service": 30, "pi-pool-hookd.service": 40}
        current = {10: 200, 11: 200, 12: -500, 13: 200, 20: 200, 21: -900, 30: 200, 40: -900, 41: -900}
        self.assertEqual(oom.plan(units, mains, current), {10: -900, 11: -500, 12: 200, 20: -900, 21: 200, 30: -900, 41: 200})

    def test_a_converged_box_needs_no_writes_and_a_raised_score_stays(self):
        units = {"prime-agent-daemon.service": {10: "prime-agent", 12: "python3"}, "sieun-pi-chat.service": {20: "node-MainThread"}}
        mains = {"prime-agent-daemon.service": 10, "sieun-pi-chat.service": 20}
        self.assertEqual(oom.plan(units, mains, {10: -900, 12: 500, 20: -900}), {})


class RunawaySession(unittest.TestCase):
    # 10-26 in small: worker 11 with its kernel 12 in session 11, a pytest command in session 20, and a recursive bash
    # command in session 30 whose forks are each smaller than the kernel and together larger.
    procs = {10: "prime-agent", 11: "prime-agent", 12: "python", 20: "bash", 21: "pytest", 30: "bash", 31: "bash", 32: "bash", 33: "bash"}
    sessions = {10: 10, 11: 11, 12: 11, 20: 20, 21: 20, 30: 30, 31: 30, 32: 30, 33: 30}

    def test_a_fork_tree_larger_than_any_one_process_outside_it_goes_first(self):
        memory = {10: 900, 11: 500, 12: 5000, 20: 4, 21: 700, 30: 1500, 31: 1600, 32: 1700, 33: 1800}
        self.assertEqual(oom.runaway(self.procs, 10, self.sessions, memory), 30)

    def test_no_session_goes_first_while_one_process_outside_holds_more(self):
        memory = {10: 900, 11: 500, 12: 9000, 20: 4, 21: 700, 30: 1500, 31: 1600, 32: 1700, 33: 1800}
        self.assertIsNone(oom.runaway(self.procs, 10, self.sessions, memory))

    def test_a_worker_session_with_its_kernels_is_never_marked(self):
        memory = {10: 900, 11: 500, 12: 90000, 20: 4, 21: 700, 30: 1, 31: 1, 32: 1, 33: 1}
        self.assertIsNone(oom.runaway(self.procs, 10, self.sessions, memory))

    def test_the_marked_session_goes_to_1000_and_a_mark_that_moved_on_goes_back_to_200(self):
        units = {"prime-agent-daemon.service": self.procs}
        current = {10: -900, 11: -500, 12: 200, 20: 1000, 21: 1000, 30: 200, 31: 200, 32: 1000, 33: 500}
        writes = oom.plan(units, {"prime-agent-daemon.service": 10}, current, frozenset({30, 31, 32, 33}))
        self.assertEqual(writes, {20: 200, 21: 200, 30: 1000, 31: 1000, 33: 1000})


class LoginScopes(unittest.TestCase):
    # 10-27 in small: a supervisor (70) that a command over ssh started in session-c155369.scope, with a worker (71), its
    # kernel (72) and an agent command (73, session 73) that all inherited tailscaled's -500, beside another ssh login
    # whose carrier (80) keeps -500 and whose command (81) goes back to 200.
    units = {
        "prime-agent-daemon.service": {10: "prime-agent"},
        "session-c155369.scope": {69: "tailscaled", 70: "prime-agent", 71: "prime-agent", 72: "python", 73: "bash", 74: "node-MainThread"},
        "session-c158784.scope": {80: "tailscaled", 81: "python3"},
    }
    current = {10: -500, 69: -500, 70: -500, 71: -500, 72: -500, 73: -500, 74: -500, 80: -500, 81: -500}

    def test_a_command_over_ssh_goes_back_to_200_and_its_carrier_keeps_its_score(self):
        units = {"session-c158784.scope": self.units["session-c158784.scope"]}
        self.assertEqual(oom.plan(units, {}, self.current), {81: 200})

    def test_the_scope_of_a_supervisor_started_over_ssh_is_scored_as_the_daemon(self):
        scope = oom.daemon_scope(self.units, 70)
        self.assertEqual(scope, "session-c155369.scope")
        units = oom.with_scope_as_daemon(self.units, scope)
        self.assertNotIn(scope, units)
        writes = oom.plan(units, {"prime-agent-daemon.service": 70}, self.current, frozenset({73, 74}))
        self.assertEqual(writes, {70: -900, 72: 200, 73: 1000, 74: 1000, 81: 200})

    def test_its_agent_command_tree_can_be_marked_and_its_kernels_cannot(self):
        units = oom.with_scope_as_daemon(self.units, "session-c155369.scope")
        procs = units["prime-agent-daemon.service"]
        sessions = {10: 10, 69: 69, 70: 69, 71: 71, 72: 71, 73: 73, 74: 73}
        memory = {10: 900, 69: 10, 70: 900, 71: 500, 72: 3000, 73: 2000, 74: 2000}
        self.assertEqual(oom.runaway(procs, 70, sessions, memory), 73)

    def test_a_supervisor_inside_its_unit_leaves_the_login_scopes_alone(self):
        self.assertIsNone(oom.daemon_scope(self.units, 10))
        self.assertIs(oom.with_scope_as_daemon(self.units, None), self.units)


class KillSessionHook(unittest.TestCase):
    def test_it_kills_only_the_marked_session_members_that_still_carry_the_mark(self):
        spec = importlib.util.spec_from_file_location("oom_kill_session", MEM / "oom-kill-session.py")
        hook = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(hook)
        with tempfile.TemporaryDirectory() as proc:
            for pid, sid, adj in ((40, 40, 1000), (41, 40, 1000), (42, 40, 200), (43, 43, 1000), (44, 40, 1000)):
                os.makedirs(f"{proc}/{pid}")
                Path(f"{proc}/{pid}/stat").write_text(f"{pid} (ba sh) S 1 {sid} {sid} 0 -1\n")
                Path(f"{proc}/{pid}/oom_score_adj").write_text(f"{adj}\n")
            os.makedirs(f"{proc}/self")
            self.assertEqual(sorted(hook.members(40, proc)), [40, 41, 44])

    def test_earlyoom_runs_it_after_each_kill_and_its_unit_has_no_memory_or_task_cap(self):
        args = earlyoom_args()
        self.assertEqual(args[args.index("-N") + 1], "/usr/local/lib/oom-protect/oom-kill-session.py")
        conf = (MEM / "earlyoom-limits.conf").read_text()
        self.assertEqual(re.findall(r"^(\w+)=(\S+)$", conf, re.M), [("MemoryMax", "infinity"), ("TasksMax", "infinity")])
        setup = (MEM / "setup-memory.sh").read_text()
        for line in ('install -m 755 "$here/oom-kill-session.py" /usr/local/lib/oom-protect/oom-kill-session.py',
                     'install -m 644 "$here/earlyoom-limits.conf" /etc/systemd/system/earlyoom.service.d/limits.conf'):
            self.assertIn(line, setup)


class EarlyoomConfig(unittest.TestCase):
    def test_thresholds_are_the_pages_5_and_2_percent(self):
        args = earlyoom_args()
        self.assertEqual(args[args.index("-m") + 1], "5,2")
        self.assertEqual(args[args.index("-s") + 1], "5,2")

    def test_avoid_and_prefer_match_the_comm_names_seen_on_us_metal02(self):
        args = earlyoom_args()
        avoid, prefer = re.compile(args[args.index("--avoid") + 1]), re.compile(args[args.index("--prefer") + 1])
        for comm in ("systemd", "sshd", "sshd-session", "tailscaled", "dockerd", "containerd", "containerd-shim", "earlyoom", "prime-agent", "qemu:ci-g17"):
            self.assertTrue(avoid.search(comm), comm)
            self.assertFalse(prefer.search(comm), comm)
        for comm in ("qemu-system-x86", "vitest", "pytest", "svelte-check"):
            self.assertTrue(prefer.search(comm), comm)
        for comm in ("node-MainThread", "python3", "chrome"):
            self.assertFalse(avoid.search(comm) or prefer.search(comm), comm)


class Heavy(unittest.TestCase):
    def run_heavy(self, *args: str, path: str) -> subprocess.CompletedProcess:
        return subprocess.run(["/bin/sh", str(MEM / "heavy"), *args], capture_output=True, text=True, env={"PATH": path})

    def test_without_systemd_run_it_runs_the_command_as_is(self):
        with tempfile.TemporaryDirectory() as tmp:
            os.symlink("/bin/echo", Path(tmp) / "echo")
            done = self.run_heavy("1G", "--", "echo", "ran", path=tmp)
        self.assertEqual((done.returncode, done.stdout), (0, "ran\n"))

    def test_a_missing_command_is_a_usage_error(self):
        self.assertEqual(self.run_heavy("1G", "--", path="/usr/bin:/bin").returncode, 2)
        self.assertEqual(self.run_heavy("1G", path="/usr/bin:/bin").returncode, 2)

    @unittest.skipUnless(Path("/run/systemd/system").is_dir(), "heavy runs CMD as is without systemd")
    def test_vitest_gets_one_worker_per_gib_of_the_size(self):
        def workers(size: str, *cmd: str, env: dict | None = None) -> str:
            with tempfile.TemporaryDirectory() as tmp:
                fake = Path(tmp) / "systemd-run"
                fake.write_text('#!/bin/sh\necho "${VITEST_MAX_WORKERS:-unset}"\n')
                fake.chmod(0o755)
                done = subprocess.run(["/bin/sh", str(MEM / "heavy"), size, "--", *cmd], capture_output=True, text=True, env={"PATH": f"{tmp}:/usr/bin:/bin", **(env or {})})
            return done.stdout.strip()

        self.assertEqual(workers("8G", "npx", "vitest", "run"), "8")
        self.assertEqual(workers("24G", "pnpm", "test"), "24")
        self.assertEqual(workers("1T", "x"), "1024")
        self.assertEqual(workers("512M", "x"), "1")
        self.assertEqual(workers("8G", "x", env={"VITEST_MAX_WORKERS": "3"}), "3")
        self.assertEqual(workers("8G", "npx", "vitest", "run", "--maxWorkers=2"), "unset")
        self.assertEqual(workers("50%", "x"), "unset")


class Zswap(unittest.TestCase):
    def test_zstd_on_and_shrinker_off_at_boot_and_from_setup(self):
        unit = (MEM / "zswap-zstd.service").read_text()
        for write in ("echo zstd > /sys/module/zswap/parameters/compressor", "echo Y > /sys/module/zswap/parameters/enabled",
                      "echo N > /sys/module/zswap/parameters/shrinker_enabled"):
            self.assertIn(write, unit)
        self.assertIn("WantedBy=sysinit.target", unit)
        setup = (MEM / "setup-memory.sh").read_text()
        for line in ('install -m 644 "$here/zswap-zstd.service" /etc/systemd/system/zswap-zstd.service',
                     "systemctl enable zswap-zstd.service", "systemctl restart zswap-zstd.service"):
            self.assertIn(line, setup)


class ThpDefrag(unittest.TestCase):
    def test_never_at_boot_and_from_setup(self):
        unit = (MEM / "thp-defrag.service").read_text()
        self.assertIn("echo never > /sys/kernel/mm/transparent_hugepage/defrag", unit)
        self.assertIn("WantedBy=sysinit.target", unit)
        setup = (MEM / "setup-memory.sh").read_text()
        for line in ('install -m 644 "$here/thp-defrag.service" /etc/systemd/system/thp-defrag.service',
                     "systemctl enable thp-defrag.service", "systemctl restart thp-defrag.service"):
            self.assertIn(line, setup)


class Sysctls(unittest.TestCase):
    def test_values_and_the_owner_ask(self):
        text = (MEM / "90-agent-memory.conf").read_text()
        values = dict(re.findall(r"^(vm\.\w+) = (\d+)$", text, re.M))
        self.assertEqual(values, {"vm.swappiness": "100", "vm.watermark_scale_factor": "125", "vm.min_free_kbytes": "1048576"})
        self.assertIn("https://cho.sh/ko/1983DC", text)


class OomPolicy(unittest.TestCase):
    def test_a_kernel_oom_kill_in_the_daemon_or_chat_unit_ends_only_its_pick(self):
        for unit in ("legacy/prime/deploy/prime-agent-daemon.service", "deploy/linux/sieun-pi-chat.service"):
            service = (ROOT / unit).read_text().split("[Service]", 1)[1].split("\n[", 1)[0]
            self.assertEqual(re.findall(r"^OOMPolicy=(\S+)$", service, re.M), ["continue"], unit)
            self.assertEqual(re.findall(r"^(Memory(?:Low|Min|ZSwapWriteback)=.*)$", service, re.M), [], f"{unit} keeps no pages in RAM ahead of others (c88)")


dump_spec = importlib.util.spec_from_file_location("oom_dump", MEM / "oom-dump.py")
oom_dump = importlib.util.module_from_spec(dump_spec)
dump_spec.loader.exec_module(oom_dump)


class OomDump(unittest.TestCase):
    def line(self, pid: int, signal: str = "SIGTERM") -> str:
        # earlyoom 1.9's own line on us-metal02, 12-01 12:03:06Z, with the pid swapped.
        return (f'sending {signal} to process {pid} uid 1001 "sleep": oom_score 1076, oom_score_adj 200, VmRSS 1 MiB, '
                f'cmdline "sleep 60"')

    def test_the_first_earlyoom_line_for_a_pid_writes_its_proc_state_and_leaves_it_running(self):
        sleeper = subprocess.Popen(["sleep", "60"])
        self.addCleanup(sleeper.wait)
        self.addCleanup(sleeper.kill)
        stat = Path(f"/proc/{sleeper.pid}/stat")
        deadline = time.monotonic() + 5
        while "(sleep) S " not in stat.read_text() and time.monotonic() < deadline:
            time.sleep(0.01)
        with tempfile.TemporaryDirectory() as tmp:
            seen: dict[int, float] = {}
            worker = oom_dump.handle(self.line(sleeper.pid), seen, tmp)
            worker.join(10)
            self.assertIsNone(oom_dump.handle(self.line(sleeper.pid, "SIGKILL"), seen, tmp))
            files = os.listdir(tmp)
            self.assertEqual(len(files), 1)
            self.assertTrue(files[0].endswith(f"-{sleeper.pid}.txt"))
            path = Path(tmp) / files[0]
            self.assertEqual(path.stat().st_mode & 0o777, 0o644)
            text = path.read_text()
            for heading in ("## cmdline\nsleep 60", "## status\nName:\tsleep", "VmRSS:", "## smaps_rollup", "Rss:", "## fds ", "## wchan ",
                            f"{sleeper.pid} sleep S->S | 0 |"):
                self.assertIn(heading, text)
            self.assertIsNone(sleeper.poll())

    def test_lines_that_name_no_pick_start_no_dump(self):
        with tempfile.TemporaryDirectory() as tmp:
            for line in ("mem avail: 120000 of 257000 MiB (46.69%), swap free: 60000 of 65535 MiB (91.55%)", "escalating to SIGKILL after 10.0 seconds"):
                self.assertIsNone(oom_dump.handle(line, {}, tmp))
            self.assertEqual(os.listdir(tmp), [])


if __name__ == "__main__":
    unittest.main()
