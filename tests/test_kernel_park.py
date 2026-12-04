"""Kernel park view (packages/sieun-rules/src/kernel-park.py): a direct child that waits on pi-pool or a provider quota lists as running.

Each case loads Prime's real rlm package from the kernel-venv, answers its host_request with what Prime 0.9.8 sent the d4 wiki dream job on
2026-12-02 for a writer the idle unload had stopped in its park (status "completed", no activity), and writes the child's session file with
the lines such a park leaves. Without kernel-park.py the parked cases read "completed" and fail.
"""

import json
import os
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
PARK = REPO / "packages" / "sieun-rules" / "src" / "kernel-park.py"
PYTHON = Path(os.environ.get("PRIME_KERNEL_PYTHON") or Path.home() / ".prime/agent/kernel-venv/bin/python")
SESSION = "01a2358f-b5bd-73bf-bd8f-c1ae92f98495"


def line(kind, at, **fields):
    return json.dumps({"type": kind, "id": "x", "parentId": "y", "timestamp": at, **fields})


def assistant(at, stop, error=None, diagnostics=None):
    message = {"role": "assistant", "content": [], "stopReason": stop}
    if error:
        message["errorMessage"] = error
    if diagnostics:
        message["diagnostics"] = diagnostics
    return line("message", at, message=message)


TASK = [line("session", "2026-12-02T07:02:19.000Z"), line("message", "2026-12-02T07:02:20.000Z", message={"role": "user", "content": "[task from parent] write one page"}),
        assistant("2026-12-02T07:02:30.000Z", "toolUse")]
SLOT_WAIT = assistant("2026-12-02T07:07:09.000Z", "error",
                      "pi-pool: pool-account@example.com is limited until 2026-12-02T07:29:59.000Z; this session waits for its slot at 2026-12-02T07:14:00.000Z.",
                      [{"type": "provider_stream_failure", "details": {"kind": "credential_unavailable", "retryAtMs": 1796195640000}}])
QUOTA_PARK = line("custom", "2026-12-02T07:02:41.000Z", customType="provider_quota_park",
                  data={"resumeAt": "2026-12-02T07:30:00.000Z", "waitingFor": "its pi-pool slot at 07:30:00Z", "provider": "anthropic"})
UNLOAD = [line("session_state", "2026-12-02T07:08:24.600Z", state={"status": "archived", "reason": "idle_unload", "listed": True}),
          line("session_state", "2026-12-02T07:08:24.700Z", state={"status": "active"})]

RUN = textwrap.dedent("""
    import asyncio, json, sys
    from pathlib import Path
    import rlm
    folder, status, park = sys.argv[1], sys.argv[2], sys.argv[3]
    row = {"rlm_child_id": "sub-88923e43", "active_session_id": None, "session_id": "%s", "session_name": "dream22-starts-index",
           "session_dir": folder, "status": status, "replied_since_task": False}
    done = {"rlm_child_id": "sub-88923e43", "session_name": "dream22-starts-index", "session_dir": folder, "status": "done", "settled": True}
    async def host_request(kind, payload=None, **_):
        return {"subagents": [row]} if kind == "rlm.list_subagents" else {"results": [done]}
    rlm.host_request = host_request
    if park == "1":
        exec(compile(open(sys.argv[4]).read(), sys.argv[4], "exec"), {"__name__": "global_rules_kernel_park", "__file__": sys.argv[4]})
    async def main():
        listed = (await rlm.rlm.list_subagents())[0]
        collected = (await rlm.rlm.collect())[0]
        act = listed.activity
        print(json.dumps({"status": listed.status, "activity": act and {"kind": act.kind, "waiting_for": act.waiting_for, "resume_at": act.resume_at},
                          "collect": collected.status, "settled": collected.settled}))
    asyncio.run(main())
""" % SESSION)


class KernelPark(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def view(self, lines, status="completed", park=True):
        (self.folder / f"{SESSION}.jsonl").write_text("\n".join(lines) + "\n")
        # -I: a pi-host job's PYTHONPATH puts pi-rlm's rlm first, which has no resume_at, so the view read "completed" there (12-05).
        done = subprocess.run([str(PYTHON), "-I", "-B", "-c", RUN, str(self.folder), status, "1" if park else "0", str(PARK)],
                              capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout.strip().splitlines()[-1])

    def test_a_child_stopped_in_a_slot_wait_lists_as_waiting(self):
        view = self.view(TASK + [QUOTA_PARK, SLOT_WAIT] + UNLOAD)
        self.assertEqual(view["status"], "running")
        self.assertEqual(view["activity"], {"kind": "waiting", "waiting_for": "a pi-pool slot", "resume_at": 1796195640000})
        self.assertEqual((view["collect"], view["settled"]), ("running", False))

    def test_a_child_stopped_in_a_quota_park_lists_as_waiting(self):
        view = self.view(TASK + [QUOTA_PARK] + UNLOAD)
        self.assertEqual(view["status"], "running")
        self.assertEqual(view["activity"]["waiting_for"], "its pi-pool slot at 07:30:00Z")

    def test_without_the_view_prime_lists_the_parked_child_as_completed(self):
        view = self.view(TASK + [QUOTA_PARK, SLOT_WAIT] + UNLOAD, park=False)
        self.assertEqual((view["status"], view["activity"], view["collect"]), ("completed", None, "done"))

    def test_a_child_that_finished_stays_completed(self):
        view = self.view(TASK + [QUOTA_PARK, line("custom", "2026-12-02T07:30:01.000Z", customType="provider_quota_resume", data={"outcome": "wake"}),
                                 assistant("2026-12-02T07:31:00.000Z", "stop")] + UNLOAD)
        self.assertEqual((view["status"], view["activity"], view["collect"]), ("completed", None, "done"))

    def test_a_child_that_failed_on_another_error_stays_completed(self):
        view = self.view(TASK + [QUOTA_PARK, assistant("2026-12-02T07:31:00.000Z", "error", "Provider returned 500")])
        self.assertEqual(view["status"], "completed")

    def test_a_parked_child_its_parent_stopped_stays_completed(self):
        view = self.view(TASK + [QUOTA_PARK, line("session_state", "2026-12-02T07:14:44.000Z", state={"status": "archived", "reason": "owner_stop"})])
        self.assertEqual(view["status"], "completed")

    def test_kernel_guard_loads_the_park_view(self):
        self.assertIn("kernel-park.py", (REPO / "packages" / "sieun-rules" / "src" / "kernel-guard.ts").read_text())

    def test_a_running_child_keeps_the_hosts_row(self):
        view = self.view(TASK + [QUOTA_PARK], status="running")
        self.assertEqual((view["status"], view["activity"]), ("running", None))


if __name__ == "__main__":
    unittest.main()
