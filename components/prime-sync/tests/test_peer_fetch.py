"""A box that cannot reach GitHub takes main from another box in hosts.json over ssh. On 12-03 the Mac sat on an IPv6-only Wi-Fi,
github.com has no IPv6 address, and every Mac fetch failed for hours while the tailnet to us-metal02 worked; prime-sync only raised t19.

SYNC_PY=<old sync.py> runs the cases against the old file, where they fail."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json, os, socket, subprocess, tempfile, threading, unittest
from pathlib import Path

SYNC = Path(os.environ.get('SYNC_PY') or Path(__file__).resolve().parents[1] / 'sync.py')
ENV = {k: v for k, v in os.environ.items() if not k.startswith('GIT_') and k != 'RLM_SESSION_DIR'}


def git(*args):
    return subprocess.run(['git', *args], env=ENV, check=True, capture_output=True, text=True).stdout.strip()


class PeerFetch(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = root = Path(temporary.name)
        for name in ('code.git', 'state.git'):
            git('init', '-q', '--bare', '-b', 'main', str(root / name))
        self.seed = root / 'seed'
        git('clone', '-q', str(root / 'code.git'), str(self.seed))
        (self.seed / 'install-manifest.json').write_text(json.dumps({'version': 1, 'entries': []}))
        self.commit('seed')
        self.peer, self.mac = self.box('peer'), self.box('mac')
        # GitHub is out of reach for the Mac only.
        git('-C', str(self.mac / 'src/sieun-pi'), 'remote', 'set-url', 'origin', str(root / 'unreachable.git'))
        bin_dir = root / 'bin'
        bin_dir.mkdir()
        # An ssh that runs the remote command in the peer's home, as `ssh sieun@us-metal02 "git-upload-pack '<path>'"` does.
        (bin_dir / 'ssh').write_text(f'#!/bin/sh\nfor a; do last="$a"; done\ncase "$*" in *sieun@peer*) ;; *) echo "ssh: connect timed out" >&2; exit 255;; esac\n'
                                     f'cd {self.peer} && HOME={self.peer} exec sh -c "$last"\n')
        (bin_dir / 'ssh').chmod(0o755)
        self.path = f"{bin_dir}:{ENV['PATH']}"
        self.hosts([{'name': 'us-metal02', 'ssh': 'sieun@peer'}])

    def commit(self, message):
        (self.seed / 'notes.txt').write_text(message + '\n')
        git('-C', str(self.seed), 'add', '-A')
        git('-c', 'user.name=t', '-c', 'user.email=t@t', '-C', str(self.seed), 'commit', '-q', '-m', message)
        git('-C', str(self.seed), 'push', '-q', 'origin', 'main')
        return git('-C', str(self.seed), 'rev-parse', 'HEAD')

    def box(self, name):
        home = self.root / name
        (home / '.prime/agent').mkdir(parents=True)
        git('clone', '-q', str(self.root / 'code.git'), str(home / 'src/sieun-pi'))
        git('clone', '-q', str(self.root / 'state.git'), str(home / 'state'))
        (home / '.config/prime-sync').mkdir(parents=True)
        (home / '.config/prime-sync/sync.json').write_text(json.dumps({'host': name, 'checkout': str(home / 'src/sieun-pi'),
                                                                      'stateDir': str(home / 'state'), 'agentDir': str(home / '.prime/agent')}))
        return home

    def hosts(self, others):
        (self.mac / '.config/sieun-pi').mkdir(parents=True, exist_ok=True)
        me = {'name': 'mac', 'hostname': socket.gethostname(), 'ssh': 'sieun@mac-itself'}
        (self.mac / '.config/sieun-pi/hosts.json').write_text(json.dumps({'version': 1, 'hosts': [me, *others]}))

    def sync(self, home, env=None):
        env = {**ENV, 'HOME': str(home), 'PATH': self.path, 'PRIME_SYNC_SETTLE': '0', **(env or {})}
        result = subprocess.run(['python3', '-B', str(SYNC)], env=env, capture_output=True, text=True)
        return json.loads(result.stdout)

    def test_a_box_that_cannot_reach_github_takes_main_from_a_peer(self):
        self.sync(self.peer)
        main = self.commit('upstream')
        self.assertEqual(self.sync(self.peer)['code'][:7], 'pulled ')
        report = self.sync(self.mac)
        self.assertTrue(report['code'].startswith('pulled '), report['code'])
        self.assertIn("from us-metal02's origin/main, because the GitHub fetch failed", report['code'])
        self.assertEqual(git('-C', str(self.mac / 'src/sieun-pi'), 'rev-parse', 'HEAD'), main)
        self.assertTrue(self.sync(self.mac)['code'].startswith(f'at {main[:7]}'))

    def test_with_no_peer_that_answers_the_run_still_fails_on_its_fetch(self):
        self.sync(self.peer)
        self.commit('upstream')
        self.sync(self.peer)
        self.hosts([{'name': 'asleep', 'ssh': 'sieun@asleep'}])
        report = self.sync(self.mac)
        self.assertTrue(report['code'].startswith('error: RuntimeError: git fetch --quiet origin main'), report['code'])
        self.assertIn('no peer could send main (asleep: ', report['code'])
        self.assertNotIn('mac-itself', report['code'])

    def test_a_peer_behind_this_box_is_refused(self):
        main = self.commit('upstream')
        git('-C', str(self.mac / 'src/sieun-pi'), 'fetch', '-q', str(self.root / 'code.git'), 'main:refs/remotes/origin/main')
        self.sync(self.peer)
        git('-C', str(self.peer / 'src/sieun-pi'), 'update-ref', 'refs/remotes/origin/main', 'HEAD~1')
        report = self.sync(self.mac)
        self.assertIn('no peer could send main (us-metal02: ', report['code'])
        self.assertEqual(git('-C', str(self.mac / 'src/sieun-pi'), 'rev-parse', 'origin/main'), main)

    def test_the_todo_is_checked_off_again_until_the_chat_takes_it(self):
        answers = []

        class Board(BaseHTTPRequestHandler):
            def do_POST(self):
                answers.append(json.loads(self.rfile.read(int(self.headers['Content-Length']))))
                code, body = (503, b'down') if len(answers) == 1 else (404, b'{"error":"No todo t19 on the board."}')
                self.send_response(code)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(('127.0.0.1', 0), Board)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        config = self.peer / '.config/prime-sync/sync.json'
        config.write_text(json.dumps({**json.loads(config.read_text()), 'forYouAgent': 'ag_agent-factory'}))
        blocked = self.peer / '.local/share/prime-sync/blocked.json'
        blocked.parent.mkdir(parents=True)
        blocked.write_text(json.dumps({'since': 1, 'owners': {}, 'todo': 't19'}))
        env = {'PI_HOST_CHAT_URL': f'http://127.0.0.1:{server.server_port}'}
        self.assertTrue(self.sync(self.peer, env)['code'].startswith('at '))
        self.assertEqual(json.loads(blocked.read_text())['todo'], 't19')
        self.sync(self.peer, env)
        self.assertEqual(json.loads(blocked.read_text()), {})
        self.assertEqual([a['ops'] for a in answers], [[{'op': 'todo_update', 'id': 't19', 'done': True}]] * 2)


if __name__ == '__main__':
    unittest.main()
