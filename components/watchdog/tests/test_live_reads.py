"""On us-metal02 on 12-03 a cycle listed 13,060 sessions and tailed every session file, though 12,831 were archived or drafts and classify()
reads each of those OK. Tailing all of them cost 188.6 CPU-s against 3.7 for the 229 live ones, and each run used 47 to 70 CPU-s
(~/work/fable-waste-look-261203). A cycle now opens only live session files, and a job whose tree root is archived still reads ARCHIVED
from the reader's cut row, which holds only the root's sessionId and lifecycle.

WATCHDOG_DIR=<folder with the old watchdog files> runs the same cases against the old cycle, where the read count case fails."""
import datetime as dt, json, os, shutil, sys, tempfile, unittest
from pathlib import Path

HERE = Path(os.environ.get('WATCHDOG_DIR') or Path(__file__).resolve().parents[1])
sys.path.insert(0, str(HERE))
import wd_common  # noqa: E402
import watchdog  # noqa: E402

ROOT = '01a14d65-a8d3-75d8-91f6-ca06a694e4ac'
LIVE = '01a14d9c-3aa8-723b-87b6-c0167dfd3db2'


def at(minutes_ago):
    return (dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=minutes_ago)).isoformat().replace('+00:00', 'Z')


def dropped_turn():
    return [{'type': 'session', 'id': LIVE, 'timestamp': at(400)},
            {'type': 'message', 'timestamp': at(300), 'message': {'role': 'user', 'content': [{'type': 'text', 'text': '[task from parent] go'}]}}]


class LiveReads(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.read, self.stat, self.calls = [], [], []
        self.saved = {name: getattr(watchdog, name, None) for name in ('pa', 'daemon_call', 'pressure', 'heartbeat_rearm', 'LOG_F', 'STATE_F',
                                                                        'outbox_notice', '_tail_events', 'slot_parks')}
        self.saved_data, self.saved_mtime = wd_common.CHAT_DATA, os.path.getmtime
        wd_common.CHAT_DATA = self.dir
        watchdog.LOG_F, watchdog.STATE_F = self.dir / 'log.jsonl', self.dir / 'state.json'
        watchdog.pressure = lambda: (0.0, 0.0)
        watchdog.daemon_call = lambda payload, *a, **k: {}
        watchdog.heartbeat_rearm = lambda recs, *a, **k: []
        watchdog.outbox_notice = lambda *a, **k: {'deliveryStatus': 'queued'}
        watchdog.slot_parks = lambda files: {}
        tail = self.saved['_tail_events']
        watchdog._tail_events = lambda path, *a, **k: self.read.append(str(path)) or tail(path, *a, **k)
        os.path.getmtime = lambda path: self.stat.append(str(path)) or self.saved_mtime(path)

    def tearDown(self):
        for name, value in self.saved.items():
            setattr(watchdog, name, value)
        wd_common.CHAT_DATA = self.saved_data
        os.path.getmtime = self.saved_mtime
        shutil.rmtree(self.dir)

    def row(self, sid, lifecycle, file, depth=0):
        return {'id': sid[-12:], 'sessionId': sid, 'sessionName': sid[:8], 'sessionFile': str(file), 'lifecycle': lifecycle, 'activity': 'idle',
                'rlmDepth': depth, 'model': {'id': 'claude-opus-5-5'}, 'messageCount': 2}

    def file(self, path, events):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(''.join(json.dumps(e) + '\n' for e in events))
        return path

    def cycle(self, rows):
        def pa(*args, **k):
            self.calls.append(args)
            out = json.dumps({'sessions': rows}) if args[:1] == ('list',) else 'Sent'
            return type('Done', (), {'returncode': 0, 'stdout': out, 'stderr': ''})()
        watchdog.pa = pa
        verdicts, _ = watchdog._cycle(verbose=False)
        return {v['sid']: v['verdict'] for v in verdicts}

    def test_a_cycle_opens_only_live_session_files(self):
        live = self.file(self.dir / f'{LIVE}.jsonl', dropped_turn())
        rows = [self.row(LIVE, 'live', live)]
        for n in range(40):
            sid = f'01a10000-0000-7000-8000-{n:012d}'
            rows.append(self.row(sid, 'archived' if n % 10 else 'draft', self.file(self.dir / f'{sid}.jsonl', dropped_turn())))
        verdicts = self.cycle(rows)
        self.assertEqual(verdicts.get(LIVE), 'DROPPED_TURN')
        self.assertEqual(sorted(set(self.read)), [str(live)], 'only the live session file is tailed')
        self.assertEqual(sorted(set(self.stat)), [str(live)], 'only the live session file is statted')
        self.assertEqual(len([c for c in self.calls if c[:1] == ('send',)]), 1)

    def test_a_job_whose_root_is_archived_still_reads_archived(self):
        (self.dir / 'chats.json').write_text(json.dumps({'ids': ['01a1164b-4a2d-742d-b27a-82f086ed0200']}))
        (self.dir / 'threads.json').write_text(json.dumps({'ids': []}))
        job = self.file(self.dir / 'session-artifacts' / ROOT / 'sub-a118b785' / f'{LIVE}.jsonl', dropped_turn())
        self.assertEqual(self.cycle([self.row(LIVE, 'live', job, depth=1), {'sessionId': ROOT, 'lifecycle': 'archived'}]).get(LIVE), 'ARCHIVED')
        self.assertEqual(self.read, [str(job)] * len(self.read))


if __name__ == '__main__':
    unittest.main()
