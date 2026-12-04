from __future__ import annotations

import http.server
import json
import sqlite3
import sys
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

PI_HOST_SCHEMA = """
CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE usage (
  thread TEXT NOT NULL, conversation INTEGER NOT NULL, entry_id INTEGER NOT NULL, model TEXT NOT NULL, at INTEGER NOT NULL,
  input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost REAL NOT NULL,
  cost_input REAL NOT NULL DEFAULT 0, cost_output REAL NOT NULL DEFAULT 0, cost_cache_read REAL NOT NULL DEFAULT 0,
  cost_cache_write REAL NOT NULL DEFAULT 0, PRIMARY KEY (thread, entry_id)
);
"""


class FakeSink:
    """Keeps each POST; fail_on makes the nth POST (1-based) raise, as a dropped connection would."""

    def __init__(self, fail_on: Optional[int] = None) -> None:
        self.posts: List[tuple] = []
        self.attempts = 0
        self.fail_on = fail_on
        self.max_body_bytes = 1_000_000

    def insert(self, body: bytes, token: str) -> None:
        self.attempts += 1
        if self.fail_on is not None and self.attempts == self.fail_on:
            raise OSError("connection reset")
        self.posts.append((body, token))

    def rows(self) -> List[Dict[str, Any]]:
        return [json.loads(line) for body, _ in self.posts for line in body.splitlines()]


class FakeChat:
    """The chat server as a box's agent relay's chat proxy reaches it: POST /api/usage/agents on 127.0.0.1, named in the home's relay.json.
    `names` is each thread's agent, a test agent's maker for its threads; `tests` names each test agent's thread's own test agent; `down`
    answers 503, as the proxy does with no live link."""

    def __init__(self, home: Path, names: Dict[str, str], tests: Optional[Dict[str, str]] = None) -> None:
        self.names = names
        self.tests = tests or {}
        self.down = False
        self.asked: List[List[str]] = []
        fake = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if fake.down or self.path != "/api/usage/agents":
                    self.send_response(503 if fake.down else 404)
                    self.end_headers()
                    return
                fake.asked.append(body["threads"])
                answer = json.dumps({"agents": {t: fake.names[t] for t in body["threads"] if t in fake.names},
                                     "tests": {t: fake.tests[t] for t in body["threads"] if t in fake.tests}}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(answer)))
                self.end_headers()
                self.wfile.write(answer)

            def log_message(self, *args: Any) -> None:
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        relay = home / ".config/pi-host-relay/relay.json"
        relay.parent.mkdir(parents=True, exist_ok=True)
        relay.write_text(json.dumps({"chatProxyPort": self.server.server_address[1]}))

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def pi_host_db(home: Path, rows: List[tuple], threads: Dict[str, str]) -> Path:
    path = home / ".prime/agent/pi-host/durable/index.sqlite"
    path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(str(path))
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name = 'usage'").fetchone():
        db.executescript(PI_HOST_SCHEMA)
    db.executemany("INSERT OR REPLACE INTO threads (id, name) VALUES (?, ?)", list(threads.items()))
    db.executemany("INSERT INTO usage VALUES (?, 1, ?, 'anthropic/claude-opus-5-5', ?, 2, 100, 1000, 50, ?, 0.00001, 0.0025, 0.0005, ?)",
                   [(thread, entry, at, 0.00301 + w, w) for thread, entry, at, w in rows])
    db.commit()
    db.close()
    return path


def assistant(entry_id: str, at_ms: int, response_id: Optional[str], output: int = 100, cost: float = 0.01) -> dict:
    stamp = f"{_iso(at_ms)}"
    return {"type": "message", "id": entry_id, "parentId": None, "timestamp": stamp,
            "message": {"role": "assistant", "content": [{"type": "text", "text": "assistant reply"}], "provider": "anthropic",
                        "model": "claude-opus-5-5", "responseId": response_id, "stopReason": "stop", "timestamp": at_ms - 2000,
                        "usage": {"input": 3, "output": output, "cacheRead": 5000, "cacheWrite": 200, "totalTokens": 5303,
                                  "cost": {"input": 0.00001, "output": cost - 0.00301, "cacheRead": 0.0025, "cacheWrite": 0.0005, "total": cost}}}}


def _iso(at_ms: int) -> str:
    from datetime import datetime, timezone
    return datetime.fromtimestamp(at_ms / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{at_ms % 1000:03d}Z"


def transcript(path: Path, session: str, entries: List[dict], name: Optional[str] = None, partial: bytes = b"") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    lines = [{"type": "session", "version": 3, "id": session, "timestamp": "2026-11-23T00:00:00.000Z", "cwd": "/tmp"}]
    if name:
        lines.append({"type": "session_info", "id": "info0001", "parentId": None, "timestamp": "2026-11-23T00:00:00.000Z", "name": name})
    with open(path, "wb") as handle:
        for line in lines + entries:
            handle.write(json.dumps(line, separators=(",", ":")).encode() + b"\n")
        handle.write(partial)
