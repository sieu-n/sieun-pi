"""The Mac's launchd PATH for prime-sync is /opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin, with no /usr/sbin. On 12-03 a dead install's
lock made held_lock call boot_time, and `sysctl` by name failed with FileNotFoundError on every run, so the runtime and links steps stopped.

SYNC_PY=<old sync.py> runs the case against the old file, where it fails."""
import importlib.util, os, subprocess, sys, unittest
from pathlib import Path

SYNC = Path(os.environ.get('SYNC_PY') or Path(__file__).resolve().parents[1] / 'sync.py')
spec = importlib.util.spec_from_file_location('prime_sync', SYNC)
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)


class BootTime(unittest.TestCase):
    def test_without_proc_stat_it_runs_sysctl_by_its_full_path(self):
        seen = []

        class NoProc(type(Path())):
            def read_text(self, *a, **k):
                raise OSError('no /proc on macOS')

        def run(argv, *a, **k):
            seen.append(argv)
            return subprocess.CompletedProcess(argv, 0, stdout='{ sec = 1796173579, usec = 403473 } Wed Dec  2 09:06:19 2026\n')
        saved = sync.Path, sync.subprocess.run
        sync.Path, sync.subprocess.run = NoProc, run
        try:
            self.assertEqual(sync.boot_time(), 1796173579.0)
        finally:
            sync.Path, sync.subprocess.run = saved
        self.assertTrue(os.path.isabs(seen[0][0]), seen[0])


if __name__ == '__main__':
    unittest.main()
