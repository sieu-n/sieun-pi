"""pi-host threads: the `usage` table of ~/.prime/agent/pi-host/durable/index.sqlite, one row per model answer, read as apps/chat reads it
(packages/pi-host/src/durable/index-db.ts readUsageRows): by rowid, on a read-only connection that never waits for pi-host's writes.

The agent comes from the chat server, which keeps every agent's threads on every box: an agent's work thread, its comm thread per room
and every root job thread filed under it name it (apps/chat `POST /api/usage/agents`). Every box asks it the same way, through this box's
agent relay's chat proxy, which forwards to the box the chat server runs on, so the Mac, which runs no chat server, names its rows too.
A test agent's thread names the agent that made it as `agent` and the test agent itself as `test_agent`, so per-agent spend counts a blind
run under the job's agent: from 12-01 to 12-04 the calls of 193 test agents, $720 at list price, read as agents of their own.
"""
from __future__ import annotations

import json
import sqlite3
import urllib.request
from pathlib import Path
from typing import Any, Dict, Iterator, List, Set, Tuple

from ..core import CHECKPOINT

CLIENT = "pi-host"
PAGE_ROWS = 2000


def open_ro(path: Path) -> sqlite3.Connection:
    db = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=2)
    db.row_factory = sqlite3.Row
    return db


def chat_url(home: Path) -> str:
    """The agent relay's chat proxy on this box, `chatProxyPort` in ~/.config/pi-host-relay/relay.json, 7792 when unset, the address a
    Mac thread reaches the chat server by (scripts/install-pi-host-box.mjs `chatUrlFor`)."""
    port = 7792
    try:
        port = int(json.loads((home / ".config/pi-host-relay/relay.json").read_text()).get("chatProxyPort") or port)
    except FileNotFoundError:
        pass
    return f"http://127.0.0.1:{port}"


def agent_names(home: Path, threads: List[str]) -> Tuple[Dict[str, str], Dict[str, str]]:
    """The agent name of each thread that has one, and the test agent's own name of each test agent's thread. A failed read raises, so the
    pass ends with its cursor kept and the next pass reads the same rows again, rather than send them with no agent."""
    request = urllib.request.Request(f"{chat_url(home)}/api/usage/agents", data=json.dumps({"threads": threads}).encode(),
                                     headers={"Content-Type": "application/json"}, method="POST")
    # 15 s is the chat proxy's own call limit for a thread's request (packages/pi-host/src/durable/chat-app.ts ChatApp).
    with urllib.request.urlopen(request, timeout=15) as response:
        answer = json.loads(response.read())
    agents, tests = answer.get("agents"), answer.get("tests", {})
    for found in (agents, tests):
        if not isinstance(found, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in found.items()):
            raise ValueError(f"POST /api/usage/agents answered no {{thread: name}} map: {found!r:.200}")
    return agents, tests


def collect(ctx: Any) -> Iterator[Any]:
    path = ctx.home / ".prime/agent/pi-host/durable/index.sqlite"
    if not path.exists():
        return
    db = open_ro(path)
    try:
        top = db.execute("SELECT max(rowid) FROM usage").fetchone()[0] or 0
        cursor = ctx.state.get("cursor")
        after = 0
        if cursor:
            # pi-host rebuilds the usage table after a schema change, which renumbers rowids; then the row at the cursor is another
            # row or gone, and the read starts again at ctx.since, whose rows the table already holds under the same keys.
            at_cursor = db.execute("SELECT thread, entry_id FROM usage WHERE rowid = ?", (cursor["after"],)).fetchone()
            if at_cursor is not None and [at_cursor[0], at_cursor[1]] == [cursor["thread"], cursor["entry"]]:
                after = cursor["after"]
        if top <= after:
            return
        agents: Dict[str, str] = {}
        tests: Dict[str, str] = {}
        asked: Set[str] = set()
        thread_names = {row[0]: row[1] for row in db.execute("SELECT id, name FROM threads")}
        while after < top:
            rows = db.execute(
                "SELECT rowid AS id, thread, conversation, entry_id, model, at, input, output, cache_read, cache_write, cost_input, cost_output,"
                " cost_cache_read, cost_cache_write FROM usage WHERE rowid > ? AND rowid <= ? AND at >= ? ORDER BY rowid LIMIT ?",
                (after, top, ctx.since, PAGE_ROWS)).fetchall()
            if not rows:
                last = db.execute("SELECT rowid, thread, entry_id FROM usage WHERE rowid <= ? ORDER BY rowid DESC LIMIT 1", (top,)).fetchone()
                if last is not None:
                    ctx.state["cursor"] = {"after": last[0], "thread": last[1], "entry": last[2]}
                break
            new = sorted({row["thread"] for row in rows} - asked)
            if new:
                found, found_tests = agent_names(ctx.home, new)
                agents.update(found)
                tests.update(found_tests)
                asked.update(new)
            for row in rows:
                provider, _, model = str(row["model"]).partition("/")
                if not model:
                    provider, model = "", provider
                yield {
                    "source_key": f"{CLIENT}:{ctx.host}:{row['thread']}:{row['entry_id']}",
                    "call_at": row["at"],
                    "agent": agents.get(row["thread"], ""),
                    "test_agent": tests.get(row["thread"], ""),
                    "thread": row["thread"],
                    "thread_name": thread_names.get(row["thread"], ""),
                    "session": str(row["conversation"]),
                    "provider": provider or "unknown",
                    "model": model,
                    "input_tokens": row["input"],
                    "output_tokens": row["output"],
                    "cache_read_tokens": row["cache_read"],
                    "cache_write_tokens": row["cache_write"],
                    "cost_input_usd": row["cost_input"],
                    "cost_output_usd": row["cost_output"],
                    "cost_cache_read_usd": row["cost_cache_read"],
                    "cost_cache_write_usd": row["cost_cache_write"],
                    "cost_source": "reported",
                }
            last = rows[-1]
            after = last["id"]
            ctx.state["cursor"] = {"after": after, "thread": last["thread"], "entry": last["entry_id"]}
            yield CHECKPOINT
    finally:
        db.close()
