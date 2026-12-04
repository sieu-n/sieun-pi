"""prime-sync deletes an old runtime release only when nothing still reads it. On 12-04 at 22:49Z it deleted release bcb3803, retired 70 min
before, while a live kernel had imported aside_browser from it, and that kernel's box open_tab failed with 'the box runner is not installed'.

SYNC_PY=<old sync.py> runs the cases against the old file, where the first two fail."""
import importlib.util, json, os, subprocess, sys, tempfile, time, unittest
from datetime import datetime, timezone
from pathlib import Path

SYNC = Path(os.environ.get('SYNC_PY') or Path(__file__).resolve().parents[1] / 'sync.py')
spec = importlib.util.spec_from_file_location('prime_sync', SYNC)
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)

DAY = 24 * 3600


class PruneReleases(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.runtime = Path(self.tmp.name).resolve() / 'runtime'
        self.agent = Path(self.tmp.name).resolve() / 'agent'
        self.agent.mkdir()
        self.now = time.time()
        self.saved = sync.processes
        sync.processes = lambda: []

    def tearDown(self):
        sync.processes = self.saved
        self.tmp.cleanup()

    def install(self, *rows):
        """Make one release per (sha, activated seconds ago) row, log the rows to history.jsonl and point current at the last one."""
        for sha, _ in rows:
            (self.runtime / 'releases' / sha / 'skills').mkdir(parents=True)
        lines = [json.dumps({'sha': sha, 'at': datetime.fromtimestamp(self.now - ago, timezone.utc).isoformat().replace('+00:00', 'Z')}) for sha, ago in rows]
        (self.runtime / 'history.jsonl').write_text('\n'.join(lines) + '\n')
        (self.runtime / 'current').symlink_to(f'releases/{rows[-1][0]}')

    def left(self):
        return sorted(path.name for path in (self.runtime / 'releases').iterdir())

    def test_a_kernel_that_started_while_a_release_was_current_keeps_it(self):
        self.install(('a' * 40, 5 * DAY), ('b' * 40, 4 * DAY), ('c' * 40, 3 * DAY), ('d' * 40, 2 * DAY))
        started = self.now - 4.5 * DAY
        sync.processes = lambda: [(started, '/home/u/.prime/agent/kernel-venv/bin/python -m rlm.repl')]
        sync.prune_releases(self.runtime, self.agent)
        self.assertEqual(self.left(), ['a' * 40, 'c' * 40, 'd' * 40])

    def test_a_release_that_a_live_process_has_as_its_cwd_stays(self):
        self.install(('a' * 40, 5 * DAY), ('b' * 40, 4 * DAY), ('c' * 40, 3 * DAY), ('d' * 40, 2 * DAY))
        holder = subprocess.Popen([sys.executable, '-c', 'import sys; sys.stdin.read()'], stdin=subprocess.PIPE, cwd=self.runtime / 'releases' / ('a' * 40) / 'skills')
        try:
            sync.prune_releases(self.runtime, self.agent)
        finally:
            holder.stdin.close()
            holder.wait()
        self.assertEqual(self.left(), ['a' * 40, 'c' * 40, 'd' * 40])

    def test_a_release_retired_within_a_day_stays_and_an_unread_older_one_goes(self):
        self.install(('a' * 40, 5 * DAY), ('b' * 40, 4 * DAY), ('c' * 40, 3 * 3600), ('d' * 40, 2 * 3600), ('e' * 40, 3600))
        removed = sync.prune_releases(self.runtime, self.agent)
        self.assertEqual(self.left(), ['b' * 40, 'c' * 40, 'd' * 40, 'e' * 40])
        self.assertEqual(removed, ['removed release aaaaaaa'])


if __name__ == '__main__':
    unittest.main()
