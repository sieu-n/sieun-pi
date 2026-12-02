import http.server, json, socket, subprocess, tempfile, threading, unittest
from pathlib import Path
import importlib.util
spec = importlib.util.spec_from_file_location('repl_guard', str(Path(__file__).resolve().parents[1] / 'repl_guard.py'))
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)

ORIG = "def f():\n    return 1\n"
GUARDED = "def f():\n    return 1\n\ndef _reopen_is_unsafe(mode):\n    return True\n"


class GuardTest(unittest.TestCase):
    def setUp(self):
        self.d = Path(tempfile.mkdtemp())
        g.WATCH = self.d
        self.repl = self.d / 'repl.py'
        a, b = self.d / 'a.py', self.d / 'b.py'
        a.write_text(ORIG); b.write_text(GUARDED)
        diff = subprocess.run(['diff', '-u', str(a), str(b)], capture_output=True, text=True).stdout
        self.patch = self.d / 'guard.patch'
        self.patch.write_text(diff)
        self.sent = []

    def run_check(self, py_ok=True, patches=None):
        def run(cmd, **kw):
            if cmd[0] == 'patch':
                return subprocess.run(cmd, **kw)
            return subprocess.CompletedProcess(cmd, 0 if py_ok else 1, '', '')
        return g.check(repl=self.repl, patches=patches or [self.patch], py=Path('/bin/true'), run=run,
                       send=lambda s, m: self.sent.append((s, m)), state_file=self.d / 'state.json', thread=lambda: 'work-thread')

    def test_guarded_file_is_left_alone(self):
        self.repl.write_text(GUARDED)
        self.assertEqual(self.run_check()['status'], 'ok')

    def test_rewritten_file_gets_the_guard_back(self):
        self.repl.write_text(ORIG)
        self.assertEqual(self.run_check()['status'], 'reapplied')
        self.assertIn('_reopen_is_unsafe', self.repl.read_text())
        self.assertEqual(self.sent, [])

    def test_the_older_patch_is_used_when_the_newer_one_does_not_fit(self):
        self.repl.write_text(ORIG)
        other = self.d / 'other.patch'
        other.write_text(subprocess.run(['diff', '-u', str(self.d / 'b.py'), str(self.d / 'a.py')], capture_output=True, text=True).stdout)
        self.assertEqual(self.run_check(patches=[other, self.patch])['status'], 'reapplied')
        self.assertIn('_reopen_is_unsafe', self.repl.read_text())

    def test_a_patch_that_does_not_apply_alerts_once(self):
        self.repl.write_text("something else entirely\n")
        first = self.run_check()
        self.assertEqual((first['status'], first.get('alerted')), ('failed', True))
        self.assertEqual(self.run_check()['status'], 'failed')
        self.assertEqual(len(self.sent), 1, 'one alert per repl.py version')

    def test_a_refused_alert_goes_again_next_cycle_to_devops_guy(self):
        # 11-26: the alert moved from ops guy to devops guy's pi-host thread through the chat service's notice route.
        self.repl.write_text("something else entirely\n")
        answers = [{'error': 'chat service answered 502'}, {'deliveryStatus': 'delivered'}]
        sent = []
        def send(session, message):
            sent.append(session)
            return answers.pop(0)
        run = lambda cmd, **kw: subprocess.run(cmd, **kw)
        with AgentsServer([{'id': 'ag_devops-guy', 'thread': 'thread-of-today'}]) as url:
            look = lambda: g.alert_thread(url)
            first = g.check(repl=self.repl, patches=[self.patch], py=Path('/bin/true'), run=run, send=send, state_file=self.d / 'state.json', thread=look)
            second = g.check(repl=self.repl, patches=[self.patch], py=Path('/bin/true'), run=run, send=send, state_file=self.d / 'state.json', thread=look)
        self.assertEqual((first.get('alert_error'), second.get('alerted')), ('chat service answered 502', True))
        self.assertEqual(sent, ['thread-of-today'] * 2)

    def test_the_warning_goes_to_the_work_thread_the_agents_list_names_now(self):
        # c281, 12-02: the thread came from a typed copy of devops guy's work thread id, so a replaced thread would get no warning.
        with AgentsServer([{'id': 'ag_vent', 'thread': 'vent-thread'}, {'id': 'ag_devops-guy', 'thread': 'replaced-thread'}]) as url:
            self.assertEqual(g.alert_thread(url), 'replaced-thread')

    def test_a_failed_lookup_sends_nothing_and_says_why_in_one_line(self):
        self.repl.write_text("something else entirely\n")
        run = lambda cmd, **kw: subprocess.run(cmd, **kw)
        sent = []
        send = lambda session, message: sent.append(session) or {'deliveryStatus': 'delivered'}
        with AgentsServer([{'id': 'ag_vent', 'thread': 'vent-thread'}]) as url:
            missing = g.check(repl=self.repl, patches=[self.patch], py=Path('/bin/true'), run=run, send=send,
                              state_file=self.d / 'state.json', thread=lambda: g.alert_thread(url))
        down = g.check(repl=self.repl, patches=[self.patch], py=Path('/bin/true'), run=run, send=send,
                       state_file=self.d / 'state.json', thread=lambda: g.alert_thread(closed_port_url()))
        self.assertEqual(sent, [])
        self.assertIn('lists no agent ag_devops-guy with a work thread', missing['alert_error'])
        self.assertIn('failed (URLError', down['alert_error'])
        self.assertNotIn('\n', missing['alert_error'] + down['alert_error'])
        self.assertNotIn('alerted', missing)
        again = g.check(repl=self.repl, patches=[self.patch], py=Path('/bin/true'), run=run, send=send,
                        state_file=self.d / 'state.json', thread=lambda: 'found-later')
        self.assertEqual((again.get('alerted'), sent), (True, ['found-later']))

    def test_a_patch_that_breaks_the_import_is_rolled_back(self):
        self.repl.write_text(ORIG)
        res = self.run_check(py_ok=False)
        self.assertEqual(res['status'], 'failed')
        self.assertEqual(self.repl.read_text(), ORIG)


class AgentsServer:
    """apps/chat's GET /api/agents on a free 127.0.0.1 port, answering the given rows; the base URL inside `with`."""
    def __init__(self, rows):
        body = json.dumps(rows).encode()
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200 if self.path == '/api/agents' else 404)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(body if self.path == '/api/agents' else b'{}')
            def log_message(self, *args):
                pass
        self.server = http.server.HTTPServer(('127.0.0.1', 0), Handler)

    def __enter__(self):
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return f'http://127.0.0.1:{self.server.server_address[1]}'

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()


def closed_port_url():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return f'http://127.0.0.1:{s.getsockname()[1]}'


if __name__ == '__main__':
    unittest.main()
