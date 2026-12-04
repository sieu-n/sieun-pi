"""Shows a direct RLM child whose turn waits on pi-pool or a provider quota as running and waiting, also after its worker stopped.

The chat service's idle unload stops the worker of a session whose turn waits for a pi-pool slot or a provider credential
(legacy/prime/user-history/src/idle-unload.ts), and the session loads again when pi-pool or its resumeAt wakes it. Prime 0.9.8 then lists
such a child to its parent as status "completed" with no activity, in rlm.list_subagents and in rlm.collect. On 2026-12-02 the d4 wiki dream
job 01a2343a read 14 parked writers that way at 07:14Z, took them for dead, deleted them with rlm.delete_subagent and started a second writer
for each. The unload had stopped them at 07:04:55Z ("parked on its provider quota until 07:30Z") and at 07:08:24Z ("waits on pi-pool until
07:14Z"), and none of them had failed.

This file wraps rlm.list_subagents and rlm.collect. A child the host lists as not running, whose session file ends in an open wait, comes back
with status "running" (collect: settled False) and activity kind "waiting", with waiting_for, waiting_since and resume_at in epoch ms. The
file's reading follows fileSlotPark in legacy/prime/user-history/src/slot-park.ts: from the end, a slot-wait or credential_unavailable error,
a provider_quota_park or a pi-pool-queue entry is a wait, and any other assistant message, a provider_quota_resume or an archive for a reason
other than the daemon's own (idle_unload, daemon_shutdown, update_discarded) ends it.

The prelude in kernel-guard.ts runs this file once per kernel. A Python with no rlm package skips the install. An rlm package whose
dataclasses lack a field this file sets (`NEEDS`) gets no install and one line on the kernel's stderr, and tests/test_kernel_park.py fails
on it for both packages a kernel loads: Prime's and pi-rlm's (packages/pi-rlm/python/src/rlm). Until 12-05 pi-rlm's lacked `resume_at` and
`RLMChildResult.activity`, so every call here raised TypeError and a bare except hid it in each pi-host kernel.
"""

import dataclasses
import datetime
import glob
import importlib
import json
import os
import re
import sys

try:
    m = importlib.import_module("rlm")
except ImportError:
    m = None

SLOT_ERROR = re.compile(r"pi-pool: this (?:run|session) waits for (?:a working slot|its slot)(?:, place (\d+) of (\d+))?(?:[\s\S]*?\bat (\d{4}-\d\d-\d\dT[\d:.]+Z))?")
NOT_A_STOP = {"idle_unload", "daemon_shutdown", "update_discarded"}
TAILS = (256 * 1024, 4 * 1024 * 1024, None)
MARKS = ('"assistant"', "provider_quota_", "pi-pool-queue", '"session_state"')
NEEDS = {"RLMSubagentActivity": ("kind", "waiting_for", "waiting_since", "resume_at"), "RLMSubagent": ("status", "activity"),
         "RLMChildResult": ("status", "settled", "error", "activity")}
_cache = {}


def missing(module):
    """The `Class.field` names this file sets that the module's dataclasses lack, empty when it can install."""
    out = []
    for name, fields in NEEDS.items():
        cls = getattr(module, name, None)
        have = {f.name for f in dataclasses.fields(cls)} if cls is not None and dataclasses.is_dataclass(cls) else set()
        out += [f"{name}.{field}" for field in fields if field not in have]
    return out


def epoch_ms(value):
    if not isinstance(value, str):
        return None
    try:
        return int(datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return None


def credential_retry(message):
    for diagnostic in message.get("diagnostics") or []:
        details = diagnostic.get("details") if isinstance(diagnostic, dict) else None
        if isinstance(details, dict) and details.get("kind") == "credential_unavailable" and isinstance(details.get("retryAtMs"), (int, float)):
            return int(details["retryAtMs"])
    return None


def classify(line):
    """"clear", a wait {"at", "waiting_for", "resume_at"}, or None for a line that says neither."""
    at = epoch_ms(line.get("timestamp"))
    kind = line.get("type")
    message = line.get("message") if isinstance(line.get("message"), dict) else {}
    if kind == "message" and message.get("role") == "assistant":
        if message.get("stopReason") != "error":
            return "clear"
        retry = credential_retry(message)
        slot = SLOT_ERROR.search(str(message.get("errorMessage") or ""))
        if retry is None and slot is None:
            return "clear"
        if retry is None and slot.group(3):
            retry = epoch_ms(slot.group(3))
        return {"at": at, "waiting_for": "a pi-pool slot", "resume_at": retry}
    custom = line.get("customType")
    data = line.get("data") if isinstance(line.get("data"), dict) else {}
    if kind == "custom" and custom == "provider_quota_park":
        return {"at": at, "waiting_for": data.get("waitingFor") or "a provider credential", "resume_at": epoch_ms(data.get("resumeAt"))}
    if kind == "custom" and custom == "pi-pool-queue":
        return {"at": at, "waiting_for": data.get("text") or "a pi-pool slot", "resume_at": None}
    if kind == "custom" and custom == "provider_quota_resume":
        return "clear"
    state = line.get("state") if isinstance(line.get("state"), dict) else {}
    if kind == "session_state" and state.get("status") == "archived" and isinstance(state.get("reason"), str) and state["reason"] not in NOT_A_STOP:
        return "clear"
    return None


def read_wait(lines):
    """The open wait the lines end in, newest last: (wait, True) once a clear was found, (wait or None, False) if the lines hold none."""
    waits = []
    for raw in reversed(lines):
        if not any(mark in raw for mark in MARKS):
            continue
        try:
            line = json.loads(raw)
        except ValueError:
            continue
        read = classify(line) if isinstance(line, dict) else None
        if read == "clear":
            return merge(waits), True
        if read:
            waits.append(read)
    return merge(waits), False


def merge(waits):
    if not waits:
        return None
    resume_at = next((w["resume_at"] for w in waits if w["resume_at"] is not None), None)
    return {"waiting_for": waits[0]["waiting_for"], "waiting_since": waits[-1]["at"], "resume_at": resume_at}


def file_wait(path):
    """read_wait of a session file, reading longer tails until one holds a clear, cached on the file's size and mtime."""
    try:
        stat = os.stat(path)
    except OSError:
        return None
    key = (stat.st_size, stat.st_mtime_ns)
    hit = _cache.get(path)
    if hit and hit[0] == key:
        return hit[1]
    wait = None
    with open(path, "rb") as handle:
        for tail in TAILS:
            start = 0 if tail is None or tail >= stat.st_size else stat.st_size - tail
            handle.seek(start)
            lines = handle.read().decode("utf-8", "replace").splitlines()
            if start:
                lines = lines[1:]
            wait, complete = read_wait(lines)
            if complete or not start:
                break
    _cache[path] = (key, wait)
    return wait


def session_file(row):
    folder = getattr(row, "session_dir", None)
    if not folder:
        return None
    session_id = getattr(row, "session_id", None)
    if session_id:
        path = os.path.join(str(folder), f"{session_id}.jsonl")
        if os.path.isfile(path):
            return path
    files = [f for f in glob.glob(os.path.join(str(folder), "*.jsonl")) if re.fullmatch(r"[0-9a-f]{8}-[0-9a-f-]{27}\.jsonl", os.path.basename(f))]
    return max(files, key=os.path.getmtime) if files else None


def waiting(row):
    """The child's open wait as an RLMSubagentActivity, or None. A session file that cannot be read leaves the host's row as it is."""
    try:
        path = session_file(row)
        wait = file_wait(path) if path else None
    except (OSError, ValueError):
        return None
    if wait is None:
        return None
    return m.RLMSubagentActivity(kind="waiting", waiting_for=wait["waiting_for"], waiting_since=wait["waiting_since"], resume_at=wait["resume_at"])


def install():
    if m is None or getattr(m.list_subagents, "global_rules_kernel_park", False):
        return
    lacks = missing(m)
    if lacks:
        print(f"global-rules: the kernel park view is off, {m.__file__} lacks {', '.join(lacks)}", file=sys.stderr)
        return
    original_list, original_collect = m.list_subagents, m.collect

    async def list_subagents():
        rows = await original_list()
        out = []
        for row in rows:
            activity = waiting(row) if row.status != "running" else None
            out.append(dataclasses.replace(row, status="running", activity=activity) if activity else row)
        return out

    async def collect(targets=None, *, timeout_ms=0):
        results = await original_collect(targets, timeout_ms=timeout_ms)
        out = []
        for result in results:
            activity = waiting(result) if result.status not in ("running", "queued") else None
            out.append(dataclasses.replace(result, status="running", settled=False, error=None, activity=activity) if activity else result)
        return out

    list_subagents.global_rules_kernel_park = True
    collect.global_rules_kernel_park = True
    list_subagents.__doc__, collect.__doc__ = original_list.__doc__, original_collect.__doc__
    m.list_subagents, m.collect = list_subagents, collect


install()
