"""Re-applies the local kernel revive guard (prime-agent#3447) when a prime-agent update or rollback rewrites rlm/repl.py.

Without the guard, a kernel revive reopens a saved write-mode file handle with mode 'w' and truncates the file it points at
(2026-10-09/10: controls.py twice). The guard is repl-guard.patch, ported 2026-10-18 to the lazy-restore repl.py of
0.9.8-daemon-fix.1-mem.2 (fix1-mem commit 61a7730), or repl-guard-pre-mem.patch (from w58) for 0.9.8-daemon-fix.1 and older,
which a rollback to bin/previous brings back. Run each watchdog cycle by cron_cycle.py.
Returns one status dict and appends it to log.jsonl when it acted or failed.
"""
import json, os, subprocess, sys, time, urllib.request
from pathlib import Path

WATCH = Path.home() / '.prime/agent/watchdog'
REPL = Path.home() / '.prime/agent/kernel-venv/lib/python3.11/site-packages/rlm/repl.py'
PY = Path.home() / '.prime/agent/kernel-venv/bin/python'
HERE = Path(__file__).resolve().parent
PATCHES = (HERE / 'repl-guard.patch', HERE / 'repl-guard-pre-mem.patch')
MARKER = '_reopen_is_unsafe'
STATE = WATCH / 'repl_guard_state.json'
# The agent whose work thread is told once per failed repl.py version through the chat service's api/agent/notice (cron_cycle.py), which
# reaches a pi-host thread; ops guy (+observability) handed this over on 11-26 (owner, t10, mwwlt2rm). The thread is looked up when the
# warning goes out, so a replaced work thread still gets it.
ALERT_AGENT = 'ag_devops-guy'


def chat_app_url():
    """apps/chat as this box reaches it, picked as scripts/install-pi-host-box.mjs chatUrlFor picks it for pi-host: PI_HOST_CHAT_URL when set,
    else on macOS the agent relay's chat proxy (chatProxyPort in ~/.config/pi-host-relay/relay.json, 7792 when unset), since apps/chat runs on
    us-metal02 only, else 127.0.0.1:5184 on the box that runs it."""
    if os.environ.get('PI_HOST_CHAT_URL'):
        return os.environ['PI_HOST_CHAT_URL'].rstrip('/')
    if sys.platform == 'darwin':
        try:
            port = json.loads((Path.home() / '.config/pi-host-relay/relay.json').read_text()).get('chatProxyPort') or 7792
        except (OSError, ValueError, AttributeError):
            port = 7792
        return f'http://127.0.0.1:{port}'
    return 'http://127.0.0.1:5184'


def alert_thread(url=None):
    """ALERT_AGENT's work thread, the `thread` of its row in apps/chat's GET /api/agents. Raises LookupError with one line when the
    server does not answer or lists no such agent. The read waits 30 s, as wd_common._get does, so a hung server cannot stop the cycle."""
    url = (url or chat_app_url()) + '/api/agents'
    try:
        with urllib.request.urlopen(url, timeout=30) as response:
            rows = json.loads(response.read().decode())
    except (OSError, ValueError) as error:
        raise LookupError(f'GET {url} failed ({type(error).__name__}: {error})') from None
    row = next((r for r in rows if isinstance(r, dict) and r.get('id') == ALERT_AGENT), None) if isinstance(rows, list) else None
    if not row or not isinstance(row.get('thread'), str) or not row['thread']:
        raise LookupError(f'GET {url} lists no agent {ALERT_AGENT} with a work thread')
    return row['thread']


def _log(entry):
    entry = {'kind': 'repl_guard', 'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), **entry}
    with open(WATCH / 'log.jsonl', 'a') as fh:
        fh.write(json.dumps(entry) + '\n')
    return entry


def check(repl=REPL, patches=PATCHES, py=PY, run=subprocess.run, send=None, state_file=STATE, thread=alert_thread):
    if not repl.exists():
        return {'status': 'no-repl'}
    text = repl.read_text(errors='ignore')
    if MARKER in text:
        return {'status': 'ok'}
    mtime = int(repl.stat().st_mtime)
    backup = repl.with_name(f'repl.py.bak-unguarded-{mtime}')
    if not backup.exists():
        backup.write_text(text)
    for patch in patches:
        dry = run(['patch', '--dry-run', '--forward', '-p0', str(repl), '-i', str(patch)], capture_output=True, text=True)
        if dry.returncode == 0:
            break
    if dry.returncode == 0:
        run(['patch', '--forward', '-p0', str(repl), '-i', str(patch)], capture_output=True, text=True)
        ok = MARKER in repl.read_text(errors='ignore') and run([str(py), '-c', 'import rlm.repl'], capture_output=True, text=True).returncode == 0
        if ok:
            return _log({'status': 'reapplied', 'repl_mtime': mtime, 'backup': str(backup)})
        repl.write_text(text)   # a guard that breaks the import is worse than none: put the file back
        result = {'status': 'failed', 'why': 'patched repl.py did not import; restored the unpatched file', 'repl_mtime': mtime}
    else:
        result = {'status': 'failed', 'why': 'no repl-guard patch applies to this repl.py: ' + (dry.stdout + dry.stderr).strip()[:200], 'repl_mtime': mtime}
    seen = {}
    try:
        seen = json.loads(state_file.read_text())
    except Exception:
        pass
    if seen.get('alerted_mtime') != mtime and send is not None:
        try:
            to = thread()
        except LookupError as error:
            # not marked as told, so the next cycle looks the thread up and sends again
            result['alert_error'] = f'no warning sent, the work thread of {ALERT_AGENT} is unknown: {error}'[:300]
            print('repl_guard: ' + result['alert_error'], file=sys.stderr)
            return _log(result)
        answer = send(to, '[watchdog] The kernel revive guard (prime-agent#3447) is missing from ' + str(repl) +
             ' after a prime-agent update or rollback, and it could not be re-applied automatically (' + result['why'][:160] +
             '). Until it is back, a kernel revive can truncate a tracked file to 0 bytes. Re-port components/watchdog/repl-guard.patch in sieun-pi' +
             ', or rebuild Prime from a tree that carries the guard (fix1-mem commit 61a7730).')
        if isinstance(answer, dict) and answer.get('error'):
            result['alert_error'] = str(answer['error'])[:200]   # not marked as told, so the next cycle sends again
        else:
            state_file.write_text(json.dumps({'alerted_mtime': mtime}))
            result['alerted'] = True
    return _log(result)
