"""The cpu-burner rule for every kernel, whatever its home: packages/sieun-rules/src/cpu-burner.ts through kernel-guard.py and send-check.ts.

Until 12-05 the rule lived only in auto-sns-agent's repo guard, which sieun-rules loads from ~/Documents/Github/auto-sns-agent. A box with
no such checkout, a checkout at an older HEAD or a guard that failed to load left every kernel with no cpu-burner rule. Here HOME is a
fixture with no auto-sns-agent checkout, so only sieun-rules can refuse the script. Each script exits before its loop, so a guard that lets
it run starts no loop.
"""

import subprocess
import unittest

from test_kernel_send_guard import REPO, KernelGuardBase

BUSY = "for j in $(seq 1 30); do taskset -c 76 timeout 1800 sh -c 'while :; do :; done' & done"
SESSION = "/home/sieun/.prime/agent/session-artifacts/01a00000-0000-7000-8000-0000000000c7/sub-00000001"


class CpuBurnerInEveryHome(KernelGuardBase):
    def setUp(self):
        super().setUp()
        self.folder = self.tmp / "home/scratch/thread-73"
        self.folder.mkdir(parents=True)
        self.script("repro-pat.sh", f"#!/bin/bash\nexit 0\n{BUSY}\n")
        self.script("plain.sh", "#!/bin/sh\nwhile [ -d \"$1\" ]; do sleep 60; done\necho ok\n")
        self.bare = self.tmp / "bare"
        self.bare.mkdir()
        subprocess.run(["/usr/bin/git", "init", "-q", str(self.bare)], check=True)

    def script(self, name, body):
        path = self.folder / name
        path.write_text(body)
        path.chmod(0o755)

    def run_at(self, home, command):
        """A kernel whose cwd is `home` runs `command`, which names the script folder only through S from an earlier cell (12-05)."""
        return self.run_cells(f"import os\nos.chdir({str(home)!r})\nS = {str(self.folder)!r}\n", f"r = await bash(f{command!r})\n",
                              env={"RLM_SESSION_DIR": SESSION})

    def test_a_kernel_at_home_in_sieun_pi_refuses_a_script_with_a_busy_loop(self):
        out = self.run_at(REPO, "{S}/repro-pat.sh pinpat2 4 30 76")
        self.assertIn("cpu-burner", out["refused"] or "", out)
        self.assertIn("repro-pat.sh", out["refused"])

    def test_a_kernel_in_a_repo_with_no_rules_refuses_a_script_with_a_busy_loop(self):
        for command in ("{S}/repro-pat.sh pinpat2 4 30 76", "timeout 1800 bash {S}/repro-pat.sh x", "cd {S} && sh ./repro-pat.sh x"):
            out = self.run_at(self.bare, command)
            self.assertIn("cpu-burner", out["refused"] or "", (command, out))

    def test_a_script_that_waits_runs(self):
        self.assert_passed(self.run_at(self.bare, "{S}/plain.sh /nonexistent"))

    def test_a_cell_that_writes_a_script_and_runs_it_is_refused_at_run_time(self):
        """The tool_call guard reads only the commands a cell runs, so the kernel half judges the script the cell wrote just before."""
        cell = (f"import os\nos.chdir({str(self.bare)!r})\nS = {str(self.folder)!r}\n"
                f"open(S + '/fresh.sh', 'w').write({('#!/bin/bash' + chr(10) + 'exit 0' + chr(10) + BUSY + chr(10))!r})\n"
                "os.chmod(S + '/fresh.sh', 0o755)\nr = await bash(f'{S}/fresh.sh x')\n")
        out = self.run_cells(cell, env={"RLM_SESSION_DIR": SESSION})
        self.assertIn("cpu-burner", out["refused"] or "", out)
        self.assertIn("fresh.sh", out["refused"])


if __name__ == "__main__":
    unittest.main()
