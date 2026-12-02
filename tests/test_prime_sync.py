from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest

REPO = Path(__file__).resolve().parents[1]
SYNC = REPO / "components/prime-sync/sync.py"
# sync.py runs from a timer with no Prime session. A run from an agent kernel inherits RLM_SESSION_DIR, which turns on the sieun-rules
# transcript guard in every Python child, and with HOME set to a test box the guard refused sync.py's read of the box's own transcripts.
ENV = {key: value for key, value in os.environ.items() if not key.startswith("GIT_") and key != "RLM_SESSION_DIR"}


def git(*args, cwd=None):
    return subprocess.run(["git", *args], cwd=cwd, env=ENV, check=True, capture_output=True, text=True).stdout.strip()


def entry(entry_id, content, updated="2026-10-18T00:00:00+00:00", kind="memory"):
    return {"id": entry_id, "kind": kind, "title": entry_id, "content": content, "path": "general", "scope": "global",
            "reference": {}, "arguments": {}, "metadata": {}, "source": "agent",
            "created_at": "2026-10-01T00:00:00+00:00", "updated_at": updated, "version": 1}


def correction(number, rule):
    return {"id": f"c{number}", "at": f"2026-10-{number:02d}T00:00:00.000Z", "chat": {"id": "x", "name": "x"}, "words": rule,
            "rule": rule, "enforcedBy": "brief", "ref": "", "status": "active", "theme": [], "repeats": []}


class PrimeSyncTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        git("init", "-q", "--bare", "-b", "main", str(self.root / "state.git"))
        git("init", "-q", "--bare", "-b", "main", str(self.root / "code.git"))
        seed = self.root / "seed"
        git("clone", "-q", str(self.root / "code.git"), str(seed))
        (seed / "skills/unslop").mkdir(parents=True)
        (seed / "skills/unslop/SKILL.md").write_text("v1\n")
        (seed / "config").mkdir()
        (seed / "config/AGENTS.md").write_text("rules\n")
        (seed / "config/settings.shared.json").write_text(json.dumps({"defaultThinkingLevel": "high"}))
        (seed / "install-manifest.json").write_text(json.dumps({"version": 1, "entries": [
            {"id": "skill:unslop", "kind": "link", "source": "skills/unslop", "scope": "home", "target": ".prime/agent/skills/unslop"},
            {"id": "agent-rules", "kind": "link", "source": "config/AGENTS.md", "scope": "home", "target": ".prime/agent/AGENTS.md"}]}))
        self.commit(seed, "seed")
        self.seed = seed

    def commit(self, checkout, message):
        git("-c", "user.name=t", "-c", "user.email=t@t", "-C", str(checkout), "add", "-A")
        git("-c", "user.name=t", "-c", "user.email=t@t", "-C", str(checkout), "commit", "-q", "-m", message)
        git("-C", str(checkout), "push", "-q", "origin", "main")

    def box(self, name, memories, corrections):
        home = self.root / name
        agent = home / ".prime/agent"
        (agent / "harness").mkdir(parents=True)
        (agent / "browser-chat").mkdir()
        (agent / "skills/unslop").mkdir(parents=True)
        (agent / "skills/unslop/SKILL.md").write_text("stale copy\n")
        self.write_harness(home, memories)
        (agent / "browser-chat/corrections.json").write_text(json.dumps({"corrections": corrections}))
        git("clone", "-q", str(self.root / "code.git"), str(home / "src/sieun-pi"))
        git("clone", "-q", str(self.root / "state.git"), str(home / "state"))
        (home / ".config/prime-sync").mkdir(parents=True)
        (home / ".config/prime-sync/sync.json").write_text(json.dumps({
            "host": name, "checkout": str(home / "src/sieun-pi"), "stateDir": str(home / "state"), "agentDir": str(agent)}))
        return home

    def chat(self, todo="t9"):
        """A stub apps/chat on 127.0.0.1: it keeps each board write as (path, body) and answers with one added-todo summary."""
        writes = []

        class Board(BaseHTTPRequestHandler):
            def do_POST(self):
                writes.append((self.path, json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
                body = json.dumps({"board": None, "summaries": [f'added a todo {todo} "x"']}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Board)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_port}", writes

    def for_you(self, home, agent):
        path = home / ".config/prime-sync/sync.json"
        path.write_text(json.dumps({**json.loads(path.read_text()), "forYouAgent": agent}))

    def write_harness(self, home, memories, refinements=()):
        state = {"schema": 1, "entries": {"prompt": {}, "memory": {m["id"]: m for m in memories}, "skill": {}, "subagent": {}},
                 "refinements": list(refinements)}
        (home / ".prime/agent/harness/harness_state.json").write_text(json.dumps(state, indent=2))

    def memories(self, home):
        return json.loads((home / ".prime/agent/harness/harness_state.json").read_text())["entries"]["memory"]

    def ledger(self, home):
        return [c["id"] for c in json.loads((home / ".prime/agent/browser-chat/corrections.json").read_text())["corrections"]]

    def sync(self, home, code=0, env=None):
        env = {**ENV, "HOME": str(home), "PRIME_SYNC_SETTLE": "0", **(env or {})}
        result = subprocess.run(["python3", "-B", str(SYNC)], env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, code, result.stdout + result.stderr)
        return json.loads(result.stdout)

    def test_two_boxes_converge_and_edits_and_deletes_travel(self):
        mac = self.box("mac", [entry("a", "mac a"), entry("b", "b")], [correction(1, "one"), correction(2, "two")])
        box = self.box("box", [entry("a", "old a", "2026-09-01T00:00:00+00:00"), entry("boxonly", "box fact")], [correction(1, "one")])
        self.sync(mac)
        self.sync(box)
        self.assertEqual(sorted(self.memories(box)), ["a", "b", "boxonly"])
        self.assertEqual(self.memories(box)["a"]["content"], "mac a")
        self.assertEqual(self.ledger(box), ["c1", "c2"])
        self.sync(mac)
        self.assertEqual(sorted(self.memories(mac)), ["a", "b", "boxonly"])

        memories = self.memories(mac)
        memories["a"] = entry("a", "mac a v2", "2026-10-18T01:00:00+00:00")
        del memories["b"]
        self.write_harness(mac, memories.values())
        ledger = json.loads((mac / ".prime/agent/browser-chat/corrections.json").read_text())
        ledger["corrections"].append(correction(3, "three"))
        (mac / ".prime/agent/browser-chat/corrections.json").write_text(json.dumps(ledger))
        self.sync(mac)
        self.sync(box)
        self.assertEqual(sorted(self.memories(box)), ["a", "boxonly"])
        self.assertEqual(self.memories(box)["a"]["content"], "mac a v2")
        self.assertEqual(self.ledger(box), ["c1", "c2", "c3"])

    def test_a_clash_goes_to_the_newer_entry(self):
        mac = self.box("mac", [entry("a", "base")], [])
        box = self.box("box", [], [])
        self.sync(mac)
        self.sync(box)
        self.write_harness(mac, [entry("a", "mac edit", "2026-10-18T02:00:00+00:00")])
        self.write_harness(box, [entry("a", "box edit", "2026-10-18T03:00:00+00:00")])
        self.sync(mac)
        self.sync(box)
        self.sync(mac)
        self.assertEqual(self.memories(mac)["a"]["content"], "box edit")
        self.assertEqual(self.memories(box)["a"]["content"], "box edit")

    def test_links_replace_copies_and_follow_main(self):
        box = self.box("box", [], [])
        report = self.sync(box)
        skill = box / ".prime/agent/skills/unslop"
        self.assertTrue(skill.is_symlink())
        self.assertEqual((skill / "SKILL.md").read_text(), "v1\n")
        self.assertEqual(os.readlink(box / ".prime/agent/AGENTS.md"), str(box / "src/sieun-pi/config/AGENTS.md"))
        self.assertIn("set defaultThinkingLevel", report["settings"])
        (self.seed / "skills/unslop/SKILL.md").write_text("v2\n")
        self.commit(self.seed, "edit")
        self.assertIn("pulled", self.sync(box)["code"])
        self.assertEqual((skill / "SKILL.md").read_text(), "v2\n")

    def test_a_link_dropped_from_the_manifest_goes_even_outside_skills(self):
        (self.seed / "legacy/helpers").mkdir(parents=True)
        (self.seed / "legacy/helpers/__init__.py").write_text("")
        manifest = json.loads((self.seed / "install-manifest.json").read_text())
        manifest["entries"].append({"id": "skill:helpers", "kind": "link", "source": "legacy/helpers", "scope": "home",
                                    "target": ".prime/agent/skills/helpers"})
        (self.seed / "install-manifest.json").write_text(json.dumps(manifest))
        self.commit(self.seed, "add helpers")
        box = self.box("box", [], [])
        self.sync(box)
        helpers = box / ".prime/agent/skills/helpers"
        self.assertTrue(helpers.is_symlink())
        manifest["entries"].pop()
        (self.seed / "install-manifest.json").write_text(json.dumps(manifest))
        self.commit(self.seed, "drop helpers")
        self.assertIn("unlinked skills/helpers", self.sync(box)["links"])
        self.assertFalse(os.path.lexists(helpers))
        self.assertTrue((box / ".prime/agent/skills/unslop").is_symlink())

    def install_runtime(self, box):
        """A stand-in for scripts/install-runtime.mjs: export the ref into releases/<sha>, switch current and log the activation."""
        installer = self.root / "fake-install.py"
        installer.write_text("""import json, subprocess, sys, time
from pathlib import Path
args = dict(zip(sys.argv[1::2], sys.argv[2::2]))
runtime = Path(args["--home"]) / ".local/share/sieun-pi-runtime"
release = runtime / "releases" / args["--ref"]
release.mkdir(parents=True)
archive = subprocess.run(["git", "-C", args["--repo"], "archive", args["--ref"]], capture_output=True, check=True).stdout
subprocess.run(["tar", "-x", "-C", str(release)], input=archive, check=True)
(release / "release.json").write_text(json.dumps({"sha": args["--ref"], "source": args["--repo"]}))
(runtime / "next").symlink_to(Path("releases") / args["--ref"])
(runtime / "next").rename(runtime / "current")
with open(runtime / "history.jsonl", "a") as log:
    log.write(json.dumps({"sha": args["--ref"], "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}) + "\\n")
""")
        config = box / ".config/prime-sync/sync.json"
        config.write_text(json.dumps({**json.loads(config.read_text()), "runtimeInstaller": ["python3", "-B", str(installer)]}))
        checkout = box / "src/sieun-pi"
        subprocess.run(["python3", "-B", str(installer), "--repo", str(checkout), "--home", str(box), "--ref", git("-C", str(checkout), "rev-parse", "HEAD")], check=True)
        return box / ".local/share/sieun-pi-runtime"

    def test_installed_runtime_follows_main_when_a_path_it_carries_changes(self):
        # 10-20: the Mac read ~/.prime/agent/AGENTS.md from a runtime pinned to an old commit until two hand installs.
        # 11-30: us-metal02 loaded ten extension commits, the context-pin fix among them, about 4 h late, because only config/ and skills/ counted.
        (self.seed / "packages/sieun-rules/src").mkdir(parents=True)
        (self.seed / "packages/sieun-rules/src/index.ts").write_text("guard v1\n")
        (self.seed / "components/prime-relay").mkdir(parents=True)
        (self.seed / "components/prime-relay/host-stats.ts").write_text("stats v1\n")
        manifest = json.loads((self.seed / "install-manifest.json").read_text())
        manifest["carries"] = ["components/prime-relay"]
        manifest["entries"].append({"id": "global-rules", "kind": "link", "source": "packages/sieun-rules/src/index.ts", "scope": "home",
                                    "target": ".prime/agent/extensions/global-rules.ts"})
        (self.seed / "install-manifest.json").write_text(json.dumps(manifest))
        self.commit(self.seed, "guards")
        box = self.box("mac", [], [])
        runtime = self.install_runtime(box)
        first = (runtime / "current").resolve()
        self.sync(box)
        skill, rules = box / ".prime/agent/skills/unslop", box / ".prime/agent/AGENTS.md"
        self.assertEqual(skill.resolve(), first / "skills/unslop")
        (self.seed / "docs").mkdir()
        (self.seed / "docs/notes.md").write_text("notes\n")
        self.commit(self.seed, "docs only")
        self.assertEqual(self.sync(box)["runtime"], [])
        self.assertEqual((runtime / "current").resolve(), first)

        def installs(path, text):
            (self.seed / path).write_text(text)
            self.commit(self.seed, path)
            main = git("-C", str(self.seed), "rev-parse", "HEAD")
            before = (runtime / "current").resolve().name
            self.assertIn(f"installed {main[:7]} over {before[:7]}", self.sync(box)["runtime"])
            self.assertEqual((runtime / "current").resolve(), runtime / "releases" / main)
            return main

        guard = installs("packages/sieun-rules/src/index.ts", "guard v2\n")
        self.assertEqual((box / ".prime/agent/extensions/global-rules.ts").read_text(), "guard v2\n")
        self.assertEqual(Path(os.readlink(box / ".prime/agent/extensions/global-rules.ts")), runtime / "releases" / guard / "packages/sieun-rules/src/index.ts")
        installs("components/prime-relay/host-stats.ts", "stats v2\n")
        (self.seed / "config/AGENTS.md").write_text("new rules\n")
        (self.seed / "skills/unslop/SKILL.md").write_text("v2\n")
        self.commit(self.seed, "rules")
        main = git("-C", str(self.seed), "rev-parse", "HEAD")
        self.assertIn(f"installed {main[:7]}", self.sync(box)["runtime"][0])
        self.assertEqual(rules.read_text(), "new rules\n")
        self.assertEqual((skill / "SKILL.md").read_text(), "v2\n")
        self.assertEqual(skill.resolve(), runtime / "releases" / main / "skills/unslop")
        self.assertEqual(self.sync(box)["runtime"], [])

    def test_a_retired_release_goes_only_when_nothing_can_read_it(self):
        box = self.box("mac", [], [])
        runtime = self.install_runtime(box)
        releases = runtime / "releases"
        for name in ("pinned", "argv", "old", "previous"):
            (releases / name).mkdir()
        history = runtime / "history.jsonl"
        current = (runtime / "current").resolve().name
        history.write_text("".join(json.dumps({"sha": sha, "at": f"2001-01-0{day}T00:00:00Z"}) + "\n" for day, sha in ((1, "old"), (2, "previous"), (3, current))))
        site = box / ".prime/agent/kernel-venv/lib/python3.12/site-packages"
        site.mkdir(parents=True)
        (site / "skills.pth").write_text(str(releases / "pinned/skills/board/src") + "\n")
        holder = subprocess.Popen(["python3", "-c", "import time; time.sleep(60)", str(releases / "argv/packages/sieun-rules/src/send-check.ts")])
        self.addCleanup(lambda: (holder.kill(), holder.wait()))
        report = self.sync(box)
        self.assertEqual(report["runtime"], ["removed release old"])
        self.assertEqual(sorted(path.name for path in releases.iterdir()), sorted(["argv", "pinned", "previous", current]))
        later = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 5))
        session = subprocess.Popen([str(self.root / "bin/prime-agent"), "-c", "import time; time.sleep(60)"], executable=sys.executable)
        self.addCleanup(lambda: (session.kill(), session.wait()))
        time.sleep(1)
        (releases / "late").mkdir()
        history.write_text(json.dumps({"sha": "late", "at": later}) + "\n" + json.dumps({"sha": current, "at": later}) + "\n")
        self.assertEqual(self.sync(box)["runtime"], [])
        self.assertTrue((releases / "late").is_dir())

    def test_runtime_install_lock_preserves_links(self):
        box = self.box("mac", [], [])
        self.sync(box)
        skill = box / ".prime/agent/skills/unslop"
        before = os.readlink(skill)
        (box / ".local/share/sieun-pi-runtime/.installing").mkdir(parents=True)
        report = self.sync(box)
        self.assertIn("installation is in progress", report["links"])
        self.assertEqual(os.readlink(skill), before)

    def lock(self, box, pid, started):
        lock = box / ".local/share/sieun-pi-runtime/.installing"
        lock.mkdir(parents=True)
        (lock / "owner.json").write_text(json.dumps({"pid": pid, "sha": "a" * 40, "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(started))}))
        return lock

    def test_an_install_lock_whose_owner_is_gone_is_taken_over(self):
        # 11-17: install pid 95074 held the Mac's lock through a 20:35Z reboot, and every run skipped links for hours.
        dead = subprocess.Popen(["true"])
        dead.wait()
        reused = subprocess.Popen(["python3", "-c", "import time; time.sleep(60)"])
        self.addCleanup(lambda: (reused.kill(), reused.wait()))
        for name, pid, started in (("dead", dead.pid, time.time()), ("boot", os.getpid(), time.time() - 400 * 86400), ("reused", reused.pid, time.time() - 60)):
            with self.subTest(name):
                box = self.box(name, [], [])
                lock = self.lock(box, pid, started)
                report = self.sync(box)
                self.assertIn(f"cleared the stale install lock of pid {pid}", " ".join(report["runtime"]))
                self.assertFalse(lock.exists())
                self.assertEqual(os.readlink(box / ".prime/agent/skills/unslop"), str(box / "src/sieun-pi/skills/unslop"))

    def test_a_live_install_lock_is_logged_once_and_raised_after_30_min(self):
        box = self.box("mac", [], [])
        self.sync(box)
        before = os.readlink(box / ".prime/agent/skills/unslop")
        self.lock(box, os.getpid(), time.time())
        log = box / ".local/share/prime-sync/sync.log"
        lines = len(log.read_text().splitlines())
        for _ in range(2):
            report = self.sync(box)
            self.assertIn(f"runtime installation by pid {os.getpid()} since", report["links"])
            self.assertTrue((box / ".local/share/sieun-pi-runtime/.installing").exists())
            self.assertEqual(os.readlink(box / ".prime/agent/skills/unslop"), before)
        self.assertEqual(len(log.read_text().splitlines()), lines + 1)
        url, writes = self.chat()
        self.for_you(box, "ag_owner-of-sieun-pi")
        report = self.sync(box, code=1, env={"PRIME_SYNC_FORYOU_S": "0", "PI_HOST_CHAT_URL": url})
        self.assertIn("its process still runs", report["links"])
        self.assertIn("runtime installation by pid", writes[0][1]["ops"][0]["text"])
        self.assertEqual(json.loads((box / ".local/share/prime-sync/blocked.json").read_text())["todo"], "t9")

    def test_broken_runtime_does_not_relink_to_protected_source(self):
        box = self.box("mac", [], [])
        self.sync(box)
        skill = box / ".prime/agent/skills/unslop"
        before = os.readlink(skill)
        runtime = box / ".local/share/sieun-pi-runtime"
        runtime.mkdir(parents=True)
        (runtime / "current").symlink_to(runtime / "releases/missing")
        report = self.sync(box, code=1)
        self.assertIn("installed runtime is invalid", report["links"])
        self.assertEqual(os.readlink(skill), before)

    def test_an_emptied_file_never_deletes_the_shared_entries(self):
        mac = self.box("mac", [entry("a", "a"), entry("b", "b")], [])
        self.sync(mac)
        self.write_harness(mac, [])
        self.assertIn("skipped", self.sync(mac)["state"])
        box = self.box("box", [], [])
        self.sync(box)
        self.assertEqual(sorted(self.memories(box)), ["a", "b"])

    def local_commit(self, checkout, path, text):
        (checkout / path).write_text(text)
        git("-c", "user.name=t", "-c", "user.email=t@t", "-C", str(checkout), "commit", "-q", "-am", f"local {path}")

    def test_local_commits_rebase_onto_main_and_keep_dirty_and_untracked_files(self):
        box = self.box("box", [], [])
        checkout = box / "src/sieun-pi"
        self.local_commit(checkout, "config/AGENTS.md", "rules\nlocal rule\n")
        (self.seed / "skills/unslop/SKILL.md").write_text("v2\nmore\n")
        self.commit(self.seed, "upstream")
        (checkout / "skills/unslop/SKILL.md").write_text("v1 dirty\n")
        (checkout / "config/settings.shared.json").write_text(json.dumps({"defaultThinkingLevel": "high", "x": 1}))
        git("-C", str(checkout), "add", "config/settings.shared.json")
        (checkout / "notes.txt").write_text("untracked\n")
        report = self.sync(box)
        self.assertTrue(report["code"].startswith("rebased 1 local commits"), report["code"])
        self.assertIn("left skills/unslop/SKILL.md as they were", report["code"])
        self.assertEqual(git("-C", str(checkout), "rev-parse", "HEAD^"), git("-C", str(self.seed), "rev-parse", "HEAD"))
        self.assertEqual((checkout / "config/AGENTS.md").read_text(), "rules\nlocal rule\n")
        self.assertEqual((checkout / "skills/unslop/SKILL.md").read_text(), "v1 dirty\n")
        self.assertEqual(git("-C", str(checkout), "show", "HEAD:skills/unslop/SKILL.md"), "v2\nmore")
        self.assertEqual((checkout / "notes.txt").read_text(), "untracked\n")
        self.assertEqual(git("-C", str(checkout), "status", "--porcelain"), "M  config/settings.shared.json\n M skills/unslop/SKILL.md\n?? notes.txt")
        self.assertEqual(git("-C", str(checkout), "stash", "list"), "")
        self.assertTrue(git("-C", str(checkout), "status", "-sb").startswith("## main...origin/main [ahead 1]"))
        self.assertIn("rebased", (box / ".local/share/prime-sync/sync.log").read_text())

    def saved(self, box, rel):
        found = list((box / ".local/share/prime-sync/carried").glob(f"*/{rel}"))
        self.assertEqual(len(found), 1, found)
        return found[0].read_text()

    def test_a_live_edit_that_clashes_with_main_is_left_alone_and_merged_once_it_no_longer_clashes(self):
        # 11-30 10:10Z: a clash on a file older than main's commit took main's bytes and dropped another job's 9 live hunks in prime-prompt.ts.
        box = self.box("box", [], [])
        checkout = box / "src/sieun-pi"
        (self.seed / "lib.ts").write_text("a\nb\nc\nd\ne\nf\n")
        (self.seed / "other.ts").write_text("a\nb\nc\nd\ne\nf\n")
        self.commit(self.seed, "add lib.ts and other.ts")
        self.sync(box)
        (checkout / "lib.ts").write_text("a\nlive b\nc\nd\ne\nf\nlive g\n")
        (checkout / "other.ts").write_text("live a\nb\nc\nd\ne\nf\n")
        old = time.time() - 600
        for rel in ("lib.ts", "other.ts"):
            os.utime(checkout / rel, (old, old))
        (self.seed / "lib.ts").write_text("a\nmain b\nc\nd\ne\nf\n")
        (self.seed / "other.ts").write_text("a\nb\nc\nd\ne\nmain f\n")
        (self.seed / "skills/unslop/SKILL.md").write_text("v2\n")
        self.commit(self.seed, "main changes all three")
        report = self.sync(box)
        self.assertIn("left lib.ts as they were", report["code"])
        self.assertIn("carried other.ts", report["code"])
        self.assertEqual(git("-C", str(checkout), "rev-parse", "HEAD"), git("-C", str(self.seed), "rev-parse", "HEAD"))
        self.assertEqual((checkout / "lib.ts").read_text(), "a\nlive b\nc\nd\ne\nf\nlive g\n")
        self.assertEqual((checkout / "other.ts").read_text(), "live a\nb\nc\nd\ne\nmain f\n")
        self.assertEqual((checkout / "skills/unslop/SKILL.md").read_text(), "v2\n")
        self.assertEqual(git("-C", str(checkout), "status", "--porcelain"), "M lib.ts\n M other.ts")
        self.assertEqual(git("-C", str(checkout), "stash", "list"), "")
        self.assertEqual(self.sync(box)["pending"], [])
        self.assertEqual((checkout / "lib.ts").read_text(), "a\nlive b\nc\nd\ne\nf\nlive g\n")
        (checkout / "lib.ts").write_text("a\nb\nc\nd\ne\nf\nlive g\n")
        self.assertEqual(self.sync(box)["pending"], ["carried lib.ts onto HEAD"])
        self.assertEqual((checkout / "lib.ts").read_text(), "a\nmain b\nc\nd\ne\nf\nlive g\n")
        self.assertEqual(self.sync(box)["pending"], [])

    def test_live_edits_on_lines_next_to_mains_change_carry_and_an_overlap_still_clashes(self):
        # 12-02: git merge-file calls hunks on adjacent lines a conflict, so a live edit of line 5 next to main's edit of line 6 left the file un-moved.
        box = self.box("box", [], [])
        checkout = box / "src/sieun-pi"
        for rel in ("next.ts", "same.ts"):
            (self.seed / rel).write_text("a\nb\nc\nd\ne\nf\n")
        self.commit(self.seed, "add next.ts and same.ts")
        self.sync(box)
        (checkout / "next.ts").write_text("a\nb\nc\nd\nlive e\nf\n")
        (checkout / "same.ts").write_text("a\nb\nc\nd\nlive e\nf\n")
        (self.seed / "next.ts").write_text("a\nb\nc\nd\ne\nmain f\n")
        (self.seed / "same.ts").write_text("a\nb\nc\nd\nmain e\nf\n")
        self.commit(self.seed, "main changes the line after the live edit in next.ts and the same line in same.ts")
        report = self.sync(box)
        self.assertIn("carried next.ts", report["code"])
        self.assertIn("left same.ts as they were", report["code"])
        self.assertEqual((checkout / "next.ts").read_text(), "a\nb\nc\nd\nlive e\nmain f\n")
        self.assertEqual((checkout / "same.ts").read_text(), "a\nb\nc\nd\nlive e\nf\n")
        self.assertEqual(git("-C", str(checkout), "status", "--porcelain"), "M next.ts\n M same.ts")

    def test_hunks_that_touch_merge_and_hunks_that_overlap_do_not(self):
        sync = self.load_sync(self.box("box", [], []))
        base = b"a\nb\nc\nd\n"
        cases = [(b"A\nb\nc\nd\n", b"a\nB\nc\nd\n", b"A\nB\nc\nd\n"),
                 (b"a\nx\nb\nc\nd\n", b"a\nB\nc\nd\n", b"a\nx\nB\nc\nd\n"),
                 (b"a\nb\nx\nc\nd\n", b"a\nB\nc\nd\n", b"a\nB\nx\nc\nd\n"),
                 (b"a\nc\nd\n", b"a\nb\nC\nd\n", b"a\nC\nd\n"),
                 (b"a\nB\nc\nd\n", b"a\nB\nc\nD\n", b"a\nB\nc\nD\n"),
                 (b"a\nB\nc\nd\n", b"a\nX\nc\nd\n", None),
                 (b"a\nx\nb\nc\nd\n", b"a\ny\nb\nc\nd\n", None),
                 (b"a\nB\nC\nd\n", b"a\nb\nX\nd\n", None),
                 (b"a\nb\nc\nd\n", b"a\nb\nc\nd", b"a\nb\nc\nd")]
        for mine, theirs, merged in cases:
            with self.subTest(mine=mine, theirs=theirs):
                self.assertEqual(sync.merge_lines(base, mine, theirs), merged)

    def live_edits_and_main_change(self):
        box = self.box("box", [], [])
        checkout = box / "src/sieun-pi"
        for rel in ("lib.ts", "other.ts"):
            (self.seed / rel).write_text("a\nb\nc\nd\ne\nf\n")
        self.commit(self.seed, "add lib.ts and other.ts")
        self.sync(box)
        for rel in ("lib.ts", "other.ts"):
            (checkout / rel).write_text("live a\nb\nc\nd\ne\nf\n")
            (self.seed / rel).write_text("a\nb\nc\nd\ne\nmain f\n")
        self.commit(self.seed, "main changes both")
        git("-C", str(checkout), "fetch", "-q", "origin", "main")
        return box, checkout

    def load_sync(self, box):
        spec = importlib.util.spec_from_file_location(f"prime_sync_{id(self)}", SYNC)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.SHARE, module.GIT_ENV = box / ".local/share/prime-sync", dict(ENV)
        return module

    def test_an_error_before_the_worktree_moves_puts_every_live_edit_back(self):
        # 11-30 15:55:36Z: update-index hit a held index.lock after main's bytes were written, and 7 files lost other sessions' hunks.
        box, checkout = self.live_edits_and_main_change()
        head = git("-C", str(checkout), "rev-parse", "HEAD")
        sync = self.load_sync(box)

        def locked(*_args):
            raise RuntimeError("git update-index: fatal: Unable to create '.git/index.lock': File exists.")

        sync.set_index = locked
        with self.assertRaises(RuntimeError):
            sync.move_checkout(checkout, head, git("-C", str(checkout), "rev-parse", "origin/main"))
        self.assertEqual(git("-C", str(checkout), "rev-parse", "HEAD"), head)
        for rel in ("lib.ts", "other.ts"):
            self.assertEqual((checkout / rel).read_text(), "live a\nb\nc\nd\ne\nf\n")
        self.assertIn("carried lib.ts, other.ts", self.sync(box)["code"])
        for rel in ("lib.ts", "other.ts"):
            self.assertEqual((checkout / rel).read_text(), "live a\nb\nc\nd\ne\nmain f\n")

    def test_a_failed_merged_write_after_the_move_keeps_the_live_edit_for_retry_pending(self):
        box, checkout = self.live_edits_and_main_change()
        sync = self.load_sync(box)
        write_file, failed = sync.write_file, []

        def full_disk(path, mode, data):
            if path.name == "lib.ts" and b"live a" in data and b"main f" in data and not failed:
                failed.append(path)
                raise OSError(28, "No space left on device")
            write_file(path, mode, data)

        sync.write_file = full_disk
        target = git("-C", str(checkout), "rev-parse", "origin/main")
        note = sync.move_checkout(checkout, git("-C", str(checkout), "rev-parse", "HEAD"), target)
        self.assertIn("left lib.ts as they were", note)
        self.assertEqual(git("-C", str(checkout), "rev-parse", "HEAD"), target)
        self.assertEqual((checkout / "lib.ts").read_text(), "live a\nb\nc\nd\ne\nf\n")
        self.assertEqual((checkout / "other.ts").read_text(), "live a\nb\nc\nd\ne\nmain f\n")
        self.assertEqual(self.sync(box)["pending"], ["carried lib.ts onto HEAD"])
        self.assertEqual((checkout / "lib.ts").read_text(), "live a\nb\nc\nd\ne\nmain f\n")

    def test_a_held_index_lock_skips_the_run_before_it_writes(self):
        box, checkout = self.live_edits_and_main_change()
        head = git("-C", str(checkout), "rev-parse", "HEAD")
        lock = checkout / ".git/index.lock"
        lock.write_text("")
        report = self.sync(box)
        self.assertIn("skipped: another git command holds", report["code"])
        self.assertIn("skipped: another git command holds", report["index"])
        self.assertEqual(git("-C", str(checkout), "rev-parse", "HEAD"), head)
        for rel in ("lib.ts", "other.ts"):
            self.assertEqual((checkout / rel).read_text(), "live a\nb\nc\nd\ne\nf\n")
        self.assertFalse((box / ".local/share/prime-sync/carried").exists())
        lock.unlink()
        self.assertIn("carried lib.ts, other.ts", self.sync(box)["code"])

    def test_a_dirty_file_the_pull_changes_rides_along(self):
        box = self.box("box", [], [])
        checkout = box / "src/sieun-pi"
        (self.seed / "config/AGENTS.md").write_text("rules\nupstream\n")
        self.commit(self.seed, "upstream")
        (checkout / "config/AGENTS.md").write_text("local\nrules\n")
        self.assertIn("pulled", self.sync(box)["code"])
        self.assertEqual((checkout / "config/AGENTS.md").read_text(), "local\nrules\nupstream\n")
        self.assertEqual(git("-C", str(checkout), "stash", "list"), "")

    def test_a_conflicting_local_commit_is_left_alone_and_logged(self):
        box = self.box("box", [], [])
        checkout = box / "src/sieun-pi"
        self.local_commit(checkout, "config/AGENTS.md", "box rules\n")
        head = git("-C", str(checkout), "rev-parse", "HEAD")
        (self.seed / "config/AGENTS.md").write_text("mac rules\n")
        self.commit(self.seed, "upstream")
        report = self.sync(box)
        self.assertIn("skipped: diverged", report["code"])
        self.assertEqual(git("-C", str(checkout), "rev-parse", "HEAD"), head)
        self.assertEqual(git("-C", str(checkout), "status", "--porcelain"), "")
        self.assertIn("conflicts", (box / ".local/share/prime-sync/sync.log").read_text())

    def test_an_untracked_file_in_the_way_stays_as_a_local_edit(self):
        box = self.box("box", [], [])
        checkout = box / "src/sieun-pi"
        (self.seed / "new.txt").write_text("upstream\n")
        self.commit(self.seed, "upstream")
        (checkout / "new.txt").write_text("mine\n")
        report = self.sync(box)
        self.assertIn("kept local new.txt", report["code"])
        self.assertEqual(git("-C", str(checkout), "rev-parse", "HEAD"), git("-C", str(self.seed), "rev-parse", "HEAD"))
        self.assertEqual((checkout / "new.txt").read_text(), "mine\n")
        self.assertEqual(git("-C", str(checkout), "status", "--porcelain"), "M new.txt")

    def test_a_blocked_checkout_tells_its_writer_and_then_the_chat(self):
        # 10-18: the Mac's checkout sat at 461986e from 08:26Z to 10:45Z with nobody told.
        box = self.box("box", [], [])
        checkout = box / "src/sieun-pi"
        head = git("-C", str(checkout), "rev-parse", "HEAD")
        (self.seed / "config/AGENTS.md").write_text("rules\nupstream\n")
        self.commit(self.seed, "upstream")
        (checkout / "config/AGENTS.md").write_text("rules\nstaged\n")
        git("-C", str(checkout), "add", "config/AGENTS.md")
        (checkout / "config/AGENTS.md").write_text("rules\nstaged then edited\n")
        session = "01a1aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee"
        transcript = box / ".prime/agent/sessions/x" / f"{session}.jsonl"
        transcript.parent.mkdir(parents=True)
        call = {"type": "toolCall", "name": "ipython", "arguments": {"code": f"open('{checkout}/config/AGENTS.md', 'w').write('x')"}}
        transcript.write_text(json.dumps({"timestamp": "2026-10-18T00:00:00Z", "message": {"content": [call]}}) + "\n")
        calls = self.root / "calls.txt"
        stub = self.root / "stub.sh"
        stub.write_text(f"#!/bin/sh\necho \"$@\" >> {calls}\n")
        stub.chmod(0o755)
        url, writes = self.chat("t7")
        self.for_you(box, "ag_owner-of-sieun-pi")
        env = {"PRIME_SYNC_BLOCK_ALERT_S": "0", "PRIME_SYNC_FORYOU_S": "0", "PRIME_SYNC_PRIME_BIN": str(stub), "PI_HOST_CHAT_URL": url}
        report = self.sync(box, env=env)
        self.assertIn("staged changes or folders on config/AGENTS.md", report["code"])
        self.assertEqual(git("-C", str(checkout), "rev-parse", "HEAD"), head)
        self.assertEqual((checkout / "config/AGENTS.md").read_text(), "rules\nstaged then edited\n")
        sent = calls.read_text()
        self.assertIn(f"send {session} [prime-sync] box's sieun-pi checkout", sent)
        self.assertEqual([(path, body["actor"], body["ops"][0]["op"]) for path, body in writes], [("/api/agents/ag_owner-of-sieun-pi/board", "agent", "todo_add")])
        self.assertEqual(json.loads((box / ".local/share/prime-sync/blocked.json").read_text())["todo"], "t7")
        self.sync(box, env=env)
        self.assertEqual(calls.read_text(), sent)
        self.assertEqual(len(writes), 1)

        git("-C", str(checkout), "reset", "-q", "--", "config/AGENTS.md")
        self.assertIn("left config/AGENTS.md as they were", self.sync(box, env=env)["code"])
        self.assertEqual(writes[1][1]["ops"], [{"op": "todo_update", "id": "t7", "done": True}])
        self.assertEqual(json.loads((box / ".local/share/prime-sync/blocked.json").read_text()), {})

    def test_a_box_with_no_for_you_agent_logs_one_line_and_writes_no_board(self):
        # 12-02 (c281): the code named the AI harness chat 01a1164b as the todo's target, after sieun-pi had moved to a sw factory agent.
        box = self.box("box", [], [])
        checkout = box / "src/sieun-pi"
        (self.seed / "config/AGENTS.md").write_text("rules\nupstream\n")
        self.commit(self.seed, "upstream")
        (checkout / "config/AGENTS.md").write_text("rules\nstaged\n")
        git("-C", str(checkout), "add", "config/AGENTS.md")
        (checkout / "config/AGENTS.md").write_text("rules\nstaged then edited\n")
        url, writes = self.chat()
        stub = self.root / "stub.sh"
        stub.write_text(f"#!/bin/sh\necho \"$@\" >> {self.root / 'board-apply.txt'}\necho 'Added a todo t9'\n")
        stub.chmod(0o755)
        env = {"PRIME_SYNC_FORYOU_S": "0", "PI_HOST_CHAT_URL": url, "PRIME_SYNC_BOARD_APPLY": str(stub), "PRIME_SYNC_PRIME_BIN": str(stub)}
        report = self.sync(box, env=env)
        self.assertIn("staged changes or folders on config/AGENTS.md", report["code"])
        line = f"no For you todo: {box / '.config/prime-sync/sync.json'} names no forYouAgent, the sw factory agent whose board gets it"
        self.assertIn(line, report.get("watch", []))
        self.assertEqual(writes, [])
        self.assertFalse((self.root / "board-apply.txt").exists())
        self.assertNotIn("todo", json.loads((box / ".local/share/prime-sync/blocked.json").read_text()))
        self.assertNotIn(line, self.sync(box, env=env).get("watch", []))
        self.assertEqual(writes, [])
        self.assertNotRegex(SYNC.read_text(), r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")

    def test_a_clash_is_told_to_the_pi_host_job_the_journal_names_and_to_nobody_when_no_write_is_found(self):
        # 12-01 09:52Z: a pi-host job's live edit of apps/chat/server/app.ts was told to the AI harness chat 01a1164b, whose 11-13
        # agent_message only named the file, because no journal covered sieun-pi and a Prime call that names a path counted as its writer.
        box = self.box("box", [], [])
        checkout = box / "src/sieun-pi"
        rels = ("apps/chat/server/app.ts", "apps/chat/server/threads.ts")
        for rel in rels:
            (self.seed / rel).parent.mkdir(parents=True, exist_ok=True)
            (self.seed / rel).write_text("a\nb\nc\n")
        self.commit(self.seed, "add the chat server")
        self.sync(box)
        for rel in rels:
            (checkout / rel).write_text("a\nb\njob c\n")
            (self.seed / rel).write_text("a\nb\nmain c\n")
        self.commit(self.seed, "main changes line c")

        job = "72ba1ed2-e04e-4284-a4da-3547edb6a3d9-455154"
        day = time.strftime("%Y-%m-%d", time.gmtime())
        record = {"session_id": job, "path": rels[0], "tool": "prime-kernel", "ts": int(os.lstat(checkout / rels[0]).st_mtime * 1000),
                  "blob": git("-C", str(checkout), "hash-object", rels[0]), "tool_use_id": None}
        (checkout / ".cache/agent-writes" / day).mkdir(parents=True)
        (checkout / ".cache/agent-writes" / day / f"{job}.jsonl").write_text(json.dumps(record) + "\n")
        chat = "01a1164b-4a2d-742d-b27a-82f086ed0200"
        call = {"type": "toolCall", "name": "ipython", "arguments": {"code": "await agent_message.send('the wiki page is stale against your "
                f"apps/chat/server/app.ts and apps/chat/server/threads.ts changes', receiver_role='child')"}}
        (box / ".prime/agent/sessions").mkdir(parents=True)
        (box / ".prime/agent/sessions" / f"{chat}.jsonl").write_text(
            json.dumps({"timestamp": "2026-11-13T03:34:52.957Z", "message": {"content": [call]}}) + "\n")

        calls, notices = self.root / "calls.txt", self.root / "notices.txt"
        prime, pi = self.root / "prime.sh", self.root / "pi-notice.sh"
        prime.write_text(f"#!/bin/sh\necho \"$@\" >> {calls}\n")
        pi.write_text(f"#!/bin/sh\ncat >> {notices}\necho >> {notices}\necho '{{\"delivered\": true}}'\n")
        for stub in (prime, pi):
            stub.chmod(0o755)
        env = {"PRIME_SYNC_BLOCK_ALERT_S": "0", "PRIME_SYNC_PRIME_BIN": str(prime), "PRIME_SYNC_PI_NOTICE": str(pi),
               "PRIME_SYNC_PI_HOST_THREADS": str(self.root / "no-threads")}
        report = self.sync(box, env=env)
        self.assertIn("left apps/chat/server/app.ts, apps/chat/server/threads.ts as they were", report["code"])
        self.assertEqual(report["pending"], [f"{rels[0]} still clashes with main; told session {job}",
                                             f"{rels[1]} still clashes with main; its writer is unknown, so nobody was told"])
        self.assertFalse(calls.exists())
        sent = [json.loads(line) for line in notices.read_text().splitlines() if line]
        self.assertEqual([(n["to"], n["from"]["name"]) for n in sent], [("72ba1ed2-e04e-4284-a4da-3547edb6a3d9", "prime-sync")])
        self.assertIn(f"your live edit of {rels[0]} clashes with main's change", sent[0]["message"])
        self.assertIn("your job 72ba1ed2-e04e-4284-a4da-3547edb6a3d9:455154", sent[0]["message"])
        self.assertEqual((checkout / ".git/agent-write-journal").read_text(), f"{os.path.realpath(checkout)}\n")

    def test_a_main_that_drops_the_tree_is_refused_with_an_alert(self):
        # 5557c587a on 10-18: a private index built from an empty tree kept one new file and deleted the other 712.
        box = self.box("box", [], [])
        checkout = box / "src/sieun-pi"
        self.sync(box)
        head = git("-C", str(checkout), "rev-parse", "HEAD")
        index = {**ENV, "GIT_INDEX_FILE": str(self.root / "private-index")}
        subprocess.run(["git", "-C", str(self.seed), "read-tree", "--empty"], env=index, check=True)
        (self.seed / "duty.ts").write_text("duty\n")
        subprocess.run(["git", "-C", str(self.seed), "add", "duty.ts"], env=index, check=True)
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-C", str(self.seed), "commit", "-q", "-m", "fix: a duty"], env=index, check=True)
        git("-C", str(self.seed), "push", "-q", "origin", "main")
        report = self.sync(box, code=1)
        self.assertTrue(report["code"].startswith("alert: origin/main"), report["code"])
        self.assertIn("drops 4 of 4 tracked files", report["code"])
        self.assertEqual(git("-C", str(checkout), "rev-parse", "HEAD"), head)
        self.assertEqual((box / ".prime/agent/skills/unslop/SKILL.md").read_text(), "v1\n")
        self.assertIn("alert: origin/main", (box / ".local/share/prime-sync/sync.log").read_text())

        git("-C", str(self.seed), "checkout", "HEAD^", "--", ".")
        self.commit(self.seed, "fix(repo): restore every file the duty commit deleted")
        self.assertTrue(self.sync(box)["code"].startswith("pulled"))
        self.assertTrue((checkout / "duty.ts").exists())

        git("-C", str(self.seed), "rm", "-q", "-r", "skills")
        (self.seed / "install-manifest.json").write_text(json.dumps({"version": 1, "entries": []}))
        self.commit(self.seed, "chore: drop the unslop skill\n\nDeletes: 1 files on purpose")
        self.assertTrue(self.sync(box)["code"].startswith("pulled"))
        self.assertFalse((checkout / "skills/unslop").exists())

    def private_commit(self, checkout, files):
        """Commit through a private index and move main with update-ref, as faa58cd5 did on 10-18, leaving the shared index behind."""
        index = {**ENV, "GIT_INDEX_FILE": str(self.root / "private-index")}
        subprocess.run(["git", "-C", str(checkout), "read-tree", "HEAD"], env=index, check=True)
        for rel, text in files.items():
            (checkout / rel).parent.mkdir(parents=True, exist_ok=True)
            (checkout / rel).write_text(text)
            subprocess.run(["git", "-C", str(checkout), "add", rel], env=index, check=True)
        tree = subprocess.run(["git", "-C", str(checkout), "write-tree"], env=index, check=True, capture_output=True, text=True).stdout.strip()
        head = git("-C", str(checkout), "rev-parse", "HEAD")
        commit = git("-c", "user.name=t", "-c", "user.email=t@t", "-C", str(checkout), "commit-tree", tree, "-p", head, "-m", "perf: private")
        git("-C", str(checkout), "update-ref", "refs/heads/main", commit, head)

    def test_a_private_index_commit_leaves_no_older_version_for_git_to_write_back(self):
        # 10-18: faa58cd5's paths sat at faa58cd5^ in the shared index from 08:26Z, and a copy of the index into the worktree put the
        # old bytes of four client files back and deleted chat-idle-motion.test.ts until 12:45Z.
        box = self.box("box", [], [])
        checkout = box / "src/sieun-pi"
        self.private_commit(checkout, {"skills/unslop/SKILL.md": "v2 fix\n", "tests/motion.test.ts": "test\n"})
        self.assertEqual(git("-C", str(checkout), "status", "--porcelain"), "MM skills/unslop/SKILL.md\nD  tests/motion.test.ts\n?? tests/")
        (checkout / "config/AGENTS.md").write_text("rules\nlive edit\n")
        report = self.sync(box)
        git("-C", str(checkout), "stash", "-q", "--keep-index")
        git("-C", str(checkout), "stash", "pop", "-q")
        self.assertEqual((checkout / "skills/unslop/SKILL.md").read_text(), "v2 fix\n")
        self.assertEqual((checkout / "tests/motion.test.ts").read_text(), "test\n")
        self.assertEqual(git("-C", str(checkout), "status", "--porcelain"), "M config/AGENTS.md")
        self.assertEqual(report["index"], ["reset to HEAD from an older commit: skills/unslop/SKILL.md, tests/motion.test.ts"])

    def test_an_older_version_already_written_back_takes_heads_bytes(self):
        box = self.box("box", [], [])
        checkout = box / "src/sieun-pi"
        self.private_commit(checkout, {"skills/unslop/SKILL.md": "v2 fix\n", "tests/motion.test.ts": "test\n"})
        git("-C", str(checkout), "stash", "-q", "--keep-index")
        git("-C", str(checkout), "stash", "pop", "-q")
        self.assertEqual((checkout / "skills/unslop/SKILL.md").read_text(), "v1\n")
        self.assertFalse((checkout / "tests/motion.test.ts").exists())
        (checkout / "config/AGENTS.md").write_text("rules\nstaged live edit\n")
        git("-C", str(checkout), "add", "config/AGENTS.md")
        report = self.sync(box)
        self.assertEqual((checkout / "skills/unslop/SKILL.md").read_text(), "v2 fix\n")
        self.assertEqual((checkout / "tests/motion.test.ts").read_text(), "test\n")
        self.assertEqual(git("-C", str(checkout), "status", "--porcelain"), "M  config/AGENTS.md")
        self.assertEqual(report["index"], ["reset to HEAD from an older commit: skills/unslop/SKILL.md and its file, tests/motion.test.ts and its file"])
        self.assertIn("reset to HEAD from an older commit", (box / ".local/share/prime-sync/sync.log").read_text())


if __name__ == "__main__":
    unittest.main()
