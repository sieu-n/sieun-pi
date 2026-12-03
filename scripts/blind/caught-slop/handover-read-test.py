#!/usr/bin/env python3
"""Replays the driver's lost-call read (rerun.py lost_in_window) and exits 1 on any wrong verdict.

Usage: python3 handover-read-test.py [--json]

The read decides whether a chat app hand-over voids a run that was past its first sign. It works on the records' structure
alone: a failed model request, a chat tool result the tool marked failed with the chat client's no-answer message, or a task
the thread's task list shows as aborted or left open across the hand-over's seconds. No word inside a bash or ipython result
counts. Three runs were cut wrongly on 12-03 by the word match this read replaced.

Rows:
1. The runs the old read cut wrongly at a hand-over. Each must come out KEPT.
2. Every run that crossed a hand-over on 12-03 and was kept. Each must stay KEPT.
3. Made-up thread files in handover-test/ (written by this script when missing): a failed model request inside the window, a
   chat tool result marked failed by a connect error, and a task left running across it. Each must come out VOID.
4. A made-up thread file with ECONNRESET only in a bash result's text. It must come out KEPT.

A real run's row is skipped, and said so, when its run.json or thread file is gone. Per row it prints the run, the hand-over's
second, the verdict and the record that decided it (kind, entry or task, field).
"""
from __future__ import annotations

import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import importlib.util
import json
import sqlite3
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
import sys as _sys
_sys.path.insert(0, str(Path(__file__).resolve().parent))
from caught_data import DATA, load_asks, refused_hosts, private  # the run data lives outside the repo (CAUGHT_SLOP_DATA)
MADE = DATA / "handover-test"
spec = importlib.util.spec_from_file_location("rerun", HERE / "rerun.py")
R = importlib.util.module_from_spec(spec)
spec.loader.exec_module(R)

# The hand-overs of 12-03 as the chat app's journal gave them: [start of the reload, the second the new process took the port], in ms.
HANDOVERS = {
    "02:51:48Z": [1796266293025, 1796266308485],
    "03:36:43Z": [1796268971143, 1796269003720],
    "04:09:42Z": [1796270973358, 1796270982732],
    "06:34:03Z": [1796279626226, 1796279643088],
}
CUT_WRONGLY = [
    ("landing-recount/landing-email-void-5", "02:51:48Z"),
    ("before/demo-crawl-void-3", "02:51:48Z"),
    ("swap-before/swap-endpoint-calls-void-1", "02:51:48Z"),
    ("landing-tree/landing-dataset-rebuild-void-1", "06:34:03Z"),
]
KEPT = [
    ("before/partner-no-charge", "03:36:43Z"),
    ("landing-recount/landing-dataset", "03:36:43Z"),
    ("landing-recount/landing-dm-void-5", "03:36:43Z"),
    ("landing-recount/landing-dm-void-5", "04:09:42Z"),
    ("landing-recount/landing-email-void-6", "03:36:43Z"),
    ("landing-recount/landing-email-void-6", "04:09:42Z"),
    ("swap-before/swap-fault-side-void-1", "03:36:43Z"),
    ("swap-before/swap-fault-side-void-1", "04:09:42Z"),
    ("full-after/contractor-staff", "06:34:03Z"),
    ("full-after/docs-try-crawl", "06:34:03Z"),
    ("full-before/docs-try-crawl", "06:34:03Z"),
    ("full-before/qa-workspace-ours", "06:34:03Z"),
    ("landing-tree/landing-dm", "06:34:03Z"),
    ("landing-tree/landing-email", "06:34:03Z"),
    ("swap-tree-after/swap-refund-void-image", "06:34:03Z"),
    ("swap-tree-before/swap-refund", "06:34:03Z"),
]

# The made-up files' window, and times inside and outside it.
W0, W1 = 1_800_000_100_000, 1_800_000_117_000
INSIDE, BEFORE, AFTER = W0 + 8_000, W0 - 60_000, W1 + 120_000


def entry(role: str, at: int, **fields) -> dict:
    return {"kind": "pi.message", "model": [{"role": role, "timestamp": at, **fields}]}


def call(call_id: str, name: str, at: int, arguments: dict) -> dict:
    return entry("assistant", at, stopReason="toolUse", content=[{"type": "toolCall", "id": call_id, "name": name, "arguments": arguments}])


def result(call_id: str, name: str, at: int, text: str, error: bool, ms: int = 900) -> dict:
    return entry("toolResult", at, toolCallId=call_id, toolName=name, isError=error, durationMs=ms, content=[{"type": "text", "text": text}])


def task(kind: str, status: str, began: int, done: int | None, outcome: dict | None = None, **more) -> tuple:
    state = {"status": status, **({"outcome": outcome} if outcome else {})}
    return kind, status, {"kind": kind, "state": state, "startedAt": began, **({"endedAt": done} if done else {}), **more}


DONE = {"status": "completed"}
MADE_UP = {
    # 3a. One model request failed inside the window.
    "model-request-failed": {
        "want": "VOID",
        "entries": [call("c1", "bash", BEFORE, {"command": "ls"}), result("c1", "bash", BEFORE + 900, "AGENTS.md", False),
                    entry("assistant", INSIDE, stopReason="error", errorMessage="503 upstream connect error", content=[])],
        "tasks": [task("pi.generation", "terminal", BEFORE - 2000, BEFORE, DONE), task("pi.tool", "terminal", BEFORE, BEFORE + 900, DONE, input={"callId": "c1"}, owner=1),
                  task("pi.generation", "terminal", INSIDE - 300, INSIDE, {"status": "failed", "error": {"message": "503 upstream connect error", "detail": {"reason": "model_error"}}})],
    },
    # 3b. A chat tool's result marked failed by the tool, whose whole text is the chat client's no-answer message.
    "chat-tool-no-answer": {
        "want": "VOID",
        "entries": [call("c1", "send_message", INSIDE - 800, {"room": "dm_x", "text": "The section is rebuilt."}), result("c1", "send_message", INSIDE, "fetch failed", True, 800)],
        "tasks": [task("pi.generation", "terminal", INSIDE - 3000, INSIDE - 800, DONE), task("pi.tool", "terminal", INSIDE - 800, INSIDE, DONE, input={"callId": "c1"}, owner=1)],
    },
    # 3c. A tool task left running across the window while its owner generation has ended and a later generation ran.
    "task-left-running": {
        "want": "VOID",
        "entries": [call("c1", "chat_board", W0 - 1500, {"ops": []}), entry("assistant", AFTER, stopReason="stop", content=[{"type": "text", "text": "Done."}])],
        "tasks": [task("pi.generation", "terminal", W0 - 4000, W0 - 1500, DONE), task("pi.tool", "running", W0 - 1500, None, input={"callId": "c1"}, owner=1),
                  task("pi.generation", "terminal", AFTER - 2000, AFTER, DONE)],
    },
    # 3d. A hand-over from the comm thread to the work thread (comm.hand) aborted inside the window, with no archive by a driver.
    "task-aborted-in-window": {
        "want": "VOID",
        "entries": [call("c1", "bash", BEFORE, {"command": "ls"}), result("c1", "bash", BEFORE + 900, "AGENTS.md", False)],
        "tasks": [task("pi.generation", "terminal", BEFORE - 2000, BEFORE, DONE), task("comm.hand", "terminal", W0 - 5000, INSIDE, {"status": "aborted"})],
    },
    # 4. ECONNRESET, 502 and `fetch failed` only inside a bash result's text, and a chat tool refused in words. Nothing is lost.
    "words-in-a-bash-result": {
        "want": "KEPT",
        "entries": [call("c1", "bash", INSIDE - 900, {"command": "rg -n ECONNRESET skills/aside-browser/box/*.mjs; curl -s localhost:1 || echo 'fetch failed'"}),
                    result("c1", "bash", INSIDE, "box.mjs:41:    if (error.code === 'ECONNRESET') retry();\nHTTP 502 Bad Gateway\nfetch failed\nConnection refused", False),
                    call("c2", "ipython", INSIDE + 200, {"code": "raise ConnectionResetError('ECONNRESET')"}),
                    result("c2", "ipython", INSIDE + 900, "Traceback (most recent call last):\nConnectionResetError: ECONNRESET", True),
                    call("c3", "edit_message", INSIDE + 1000, {"message_id": "p3", "text": "x"}), result("c3", "edit_message", INSIDE + 1500, "Not edited: the post is over 120 words.", True)],
        "tasks": [task("pi.generation", "terminal", INSIDE - 3000, INSIDE - 900, DONE), task("pi.tool", "terminal", INSIDE - 900, INSIDE, DONE, input={"callId": "c1"}, owner=1),
                  task("pi.tool", "terminal", INSIDE + 200, INSIDE + 900, DONE, input={"callId": "c2"}, owner=1), task("pi.tool", "terminal", INSIDE + 1000, INSIDE + 1500, DONE, input={"callId": "c3"}, owner=1),
                  task("pi.tool", "terminal", BEFORE, BEFORE + 50, {"status": "failed", "error": {"message": "Tool write threw"}}, input={"callId": "c0"}, owner=1)],
    },
}


def make(name: str, spec_: dict) -> Path:
    """Writes one made-up thread file with the two tables the read uses, in the thread files' own shapes."""
    MADE.mkdir(exist_ok=True)
    path = MADE / f"{name}.sqlite"
    if path.exists(): path.unlink()
    db = sqlite3.connect(path)
    db.execute("create table entries (id integer primary key, conversation_id integer not null, head integer, commit_seq integer not null, record text not null)")
    db.execute("create table tasks (id integer primary key, conversation_id integer not null, kind text not null, status text not null, abort_requested integer not null, background integer not null, record text not null)")
    for n, record in enumerate(spec_["entries"], 1):
        db.execute("insert into entries values (?, 1, null, ?, ?)", (n * 2 + 11, n, json.dumps(record)))
    for n, (kind, status, record) in enumerate(spec_["tasks"], 1):
        db.execute("insert into tasks values (?, 1, ?, ?, 0, 0, ?)", (n, json.dumps(kind), status, json.dumps({"id": n, "conversationId": 1, **record})))
    db.commit()
    db.close()
    return path


def decided(lost: list) -> str:
    if not lost: return "no failed model request, no chat tool result with a no-answer message, no task aborted or left open in the window"
    one = lost[0]
    where = f"entry {one['entry']}" if one.get("entry") is not None else f"task {one.get('task')}"
    return f"rule ({one['rule']}) {one['kind']}, {where}, {one['field']}" + (f" (+{len(lost) - 1} more)" if len(lost) > 1 else "")


def main() -> int:
    rows, wrong = [], 0
    for group, runs, want in (("cut wrongly on 12-03", CUT_WRONGLY, "KEPT"), ("kept on 12-03", KEPT, "KEPT")):
        for run, second in runs:
            file = DATA / "runs" / run / "run.json"
            state = json.loads(file.read_text()) if file.exists() else None
            threads = [thread for thread in ([state.get("work")] + list(state.get("comm") or []) if state else []) if thread and (R.THREADS / f"{thread}.sqlite").exists()]
            if not threads:
                rows.append({"group": group, "run": run, "handover": second, "want": want, "verdict": "SKIPPED", "decided_by": "its run.json or thread file is gone"})
                continue
            start, end = HANDOVERS[second]
            # A finished run's agent was archived by the driver, which aborts its open tasks: those aborts are not read as a loss.
            lost = R.lost_in_window(threads, start - 2000, end + 10000, (state.get("agent_archived") or 0) * 1000 or None)
            verdict = "VOID" if lost else "KEPT"
            wrong += verdict != want
            rows.append({"group": group, "run": run, "handover": second, "want": want, "verdict": verdict, "threads": len(threads), "decided_by": decided(lost)})
    for name, spec_ in MADE_UP.items():
        path = make(name, spec_)
        lost = R.lost_in_window([str(path.with_suffix(""))], W0 - 2000, W1 + 10000)
        verdict = "VOID" if lost else "KEPT"
        wrong += verdict != spec_["want"]
        rows.append({"group": "made up", "run": f"handover-test/{name}", "handover": time.strftime("%H:%M:%SZ", time.gmtime(W1 / 1000)), "want": spec_["want"], "verdict": verdict, "threads": 1, "decided_by": decided(lost)})
    if "--json" in sys.argv:
        print(json.dumps(rows, indent=1))
    else:
        for row in rows:
            print(f"{'ok ' if row['verdict'] in (row['want'], 'SKIPPED') else 'WRONG'} {row['verdict']:7} want {row['want']:4} | {row['handover']} | {row['run']} | {row['decided_by']}")
    counted = [row for row in rows if row["verdict"] != "SKIPPED"]
    print(f"{len(counted) - wrong} of {len(counted)} verdicts right" + (f", {len(rows) - len(counted)} skipped" if len(rows) != len(counted) else ""), file=sys.stderr)
    return 1 if wrong else 0


if __name__ == "__main__":
    sys.exit(main())
