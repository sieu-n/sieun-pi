"""scripts/skills-inventory.py on a throwaway home: which harness entries become copies.

    python3 -B -m unittest tests/test_skills_inventory.py
"""

import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

SCANNER = Path(__file__).resolve().parent.parent / "scripts/skills-inventory.py"


def store(path: Path, entries: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"version": 1, "entries": entries}))


def entry(title: str) -> dict:
    return {"title": title, "content": f"{title}.", "updated_at": "2026-11-25T00:00:00Z", "source": "refine", "version": 1}


class HarnessCopies(unittest.TestCase):
    def test_agent_store_skills_and_subagents_are_copies_that_name_the_agent(self):
        with tempfile.TemporaryDirectory() as home:
            store(Path(home, ".prime/agent/harness/harness_state.json"), {"skill": {"release_notes": entry("Global release notes")}, "memory": {"a_rule": entry("A rule")}})
            store(Path(home, ".pi/agent/agents/tester/harness/harness_state.json"), {
                "skill": {"release_notes": entry("Tester release notes")},
                "subagent": {"pr_reviewer": entry("Reviews a PR")},
                "memory": {"a_fact": entry("A fact")},
                "prompt": {"a_note": entry("A note")},
            })
            out = Path(home, "inventory.json")
            subprocess.run([sys.executable, "-B", str(SCANNER), "--no-mac", "--no-usage", "--out", str(out)], env={**os.environ, "HOME": home},
                           check=True, capture_output=True)
            copies = json.loads(out.read_text())["copies"]
            harness = sorted((c["path"], c["source"], c["name"], c["how"]) for c in copies if c["path"].startswith("harness:"))
            self.assertEqual(harness, [
                ("harness:skill:release_notes", "harness-skill", "release_notes", "Prime continual harness (global)"),
                ("harness:skill:tester/release_notes", "harness-skill", "release_notes", "pi-host agent memory (tester)"),
                ("harness:subagent:tester/pr_reviewer", "harness-subagent", "pr_reviewer", "pi-host agent memory (tester)"),
            ])


class DeadRefs(unittest.TestCase):
    def test_a_path_in_a_sibling_skill_or_the_plugin_root_is_no_dead_ref(self):
        with tempfile.TemporaryDirectory() as home:
            plugin = Path(home, ".claude/plugins/cache/market/kit/1.0.0")
            (plugin / "scripts").mkdir(parents=True)
            (plugin / "scripts/client.mjs").write_text("")
            (plugin / "skills/other/references").mkdir(parents=True)
            (plugin / "skills/other/references/governance.md").write_text("")
            (plugin / "skills/main").mkdir(parents=True)
            (plugin / "skills/main/SKILL.md").write_text(
                "---\nname: main\ndescription: A test.\n---\n\nSee references/governance.md in other, run scripts/client.mjs, and read references/missing.md.\n")
            Path(home, ".claude/settings.json").write_text(json.dumps({"enabledPlugins": {"kit@market": True}}))
            out = Path(home, "inventory.json")
            subprocess.run([sys.executable, "-B", str(SCANNER), "--no-mac", "--no-usage", "--out", str(out)], env={**os.environ, "HOME": home},
                           check=True, capture_output=True)
            main = [c for c in json.loads(out.read_text())["copies"] if c["path"].endswith("/skills/main")]
            self.assertEqual([c["deadRefs"] for c in main], [["references/missing.md"]])


def long_skill(intro: str) -> str:
    filler = "\n".join(f"{i}. Check item {i} of the release list before you go on." for i in range(1, 160))
    return (f"---\nname: long-guide\ndescription: A test.\n---\n\n# long-guide\n\n{intro}\n\n## Steps\n\n{filler}\n\n"
            "```sh\n## not a heading\n```\n\n## Rollback\n\nNever roll back by hand.\n")


class DeepSections(unittest.TestCase):
    def scan(self, home: str) -> dict:
        out = Path(home, "inventory.json")
        subprocess.run([sys.executable, "-B", str(SCANNER), "--no-mac", "--no-usage", "--out", str(out)], env={**os.environ, "HOME": home},
                       check=True, capture_output=True)
        return next(c for c in json.loads(out.read_text())["copies"] if c["path"].endswith("/skills/long-guide"))

    def test_a_section_past_the_read_length_fails_until_the_first_part_names_it(self):
        with tempfile.TemporaryDirectory() as home:
            path = Path(home, ".claude/skills/long-guide/SKILL.md")
            path.parent.mkdir(parents=True)
            text = long_skill("Use when you ship.")
            path.write_text(text)
            found = self.scan(home)["deepSections"]
            self.assertEqual(found, {"readChars": 6000, "sections": [{"heading": "Rollback", "offset": text.index("## Rollback")}]})
            self.assertGreater(found["sections"][0]["offset"], found["readChars"])

            path.write_text(long_skill("Use when you ship. The `rollback` section at the end says how to undo a release."))
            self.assertIsNone(self.scan(home)["deepSections"])

            path.write_text(long_skill("Use when you ship. Never start a rollbacks list."))
            self.assertEqual([s["heading"] for s in self.scan(home)["deepSections"]["sections"]], ["Rollback"])

    def test_a_copy_that_matches_its_upstream_hash_is_marked_as_shipped(self):
        spec = importlib.util.spec_from_file_location("skills_inventory", SCANNER)
        scanner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(scanner)
        text = long_skill("Use when you ship.")
        row = {"box": "us-metal02", "path": "/x/skills/long-guide", "realPath": "/x/skills/long-guide", "linkTarget": None, "how": "test", "runtimes": [],
               "source": "sieun-pi", "root": "/x/skills", "exists": True, "name": "long-guide", "skillMd": "/x/skills/long-guide/SKILL.md",
               "hash": hashlib.sha256(text.encode()).hexdigest(), "deepSections": scanner.deep_sections(text)}
        scans = lambda: [{"box": "us-metal02", "scannedAt": None, "ok": True, "error": None, "rows": [dict(row)]}]
        shipped = {"upstreams": {"long-guide": {"url": "https://example.com/long-guide", "sha256": row["hash"]}}}
        edited = {"upstreams": {"long-guide": {"url": "https://example.com/long-guide", "sha256": "0" * 64}}}
        self.assertEqual(scanner.build(scans(), shipped)["copies"][0]["asShipped"], "https://example.com/long-guide")
        self.assertIsNone(scanner.build(scans(), edited)["copies"][0]["asShipped"])
        self.assertIsNone(scanner.build(scans(), {})["copies"][0]["asShipped"])

    def test_an_upstream_with_a_family_judges_only_that_family(self):
        spec = importlib.util.spec_from_file_location("skills_inventory", SCANNER)
        scanner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(scanner)
        base = {"box": "us-metal02", "linkTarget": None, "how": "test", "runtimes": [], "exists": True, "name": "frontend-design", "deepSections": None}
        ours = {**base, "path": "/x/sieun-pi/skills/frontend-design", "realPath": "/x/sieun-pi/skills/frontend-design", "source": "sieun-pi", "root": "/x/sieun-pi/skills",
                "skillMd": "/x/sieun-pi/skills/frontend-design/SKILL.md", "hash": "a" * 64}
        theirs = {**base, "path": "/x/slack-green/.agents/skills/stack/frontend-design", "realPath": "/x/slack-green/.agents/skills/stack/frontend-design",
                  "source": "repo:slack-green", "root": "/x/slack-green/.agents/skills", "skillMd": "/x/slack-green/.agents/skills/stack/frontend-design/SKILL.md", "hash": "b" * 64}
        scans = lambda: [{"box": "us-metal02", "scannedAt": None, "ok": True, "error": None, "rows": [dict(ours), dict(theirs)]}]
        kinds = lambda config: {c["path"].split("/")[2]: c["kind"] for c in scanner.build(scans(), config)["skills"]}
        entry = {"url": "https://example.com/frontend-design", "sha256": "a" * 64}
        self.assertEqual(kinds({"upstreams": {"frontend-design": entry}}), {"sieun-pi": "upstream", "slack-green": "fork"})
        self.assertEqual(kinds({"upstreams": {"frontend-design": {**entry, "family": "sieun-pi"}}}), {"sieun-pi": "upstream", "slack-green": "ours"})


class OneScanAtATime(unittest.TestCase):
    """On 12-05 12 scans of the live inventory ran at once from apps/chat copies whose servers had ended, 34 GB of RAM and swap together."""

    def test_a_scan_of_a_file_another_scan_holds_exits_at_once_and_writes_nothing(self):
        import fcntl

        with tempfile.TemporaryDirectory() as home:
            out = Path(home, "inventory.json")
            with open(out.with_suffix(".lock"), "w") as held:
                fcntl.flock(held, fcntl.LOCK_EX)
                r = subprocess.run([sys.executable, "-B", str(SCANNER), "--no-mac", "--no-usage", "--out", str(out)], env={**os.environ, "HOME": home},
                                   capture_output=True, text=True, timeout=60)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("skipped the scan: another scan writes", r.stderr)
            self.assertFalse(out.exists())

    def test_a_scan_process_ends_when_its_parent_ends(self):
        scripts = str(SCANNER.parent)
        child = f"import os, sys, time; sys.path.insert(0, {scripts!r}); import skills_usage; skills_usage.die_with_parent(int(sys.argv[1])); time.sleep(60)"
        parent = ("import subprocess, sys, os; p = subprocess.Popen([sys.executable, '-c', sys.argv[1], str(os.getpid())]); "
                  "print(p.pid, flush=True); sys.stdin.read(); os._exit(0)")
        starter = subprocess.Popen([sys.executable, "-c", parent, child], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        pid = int(starter.stdout.readline())
        time.sleep(1)
        self.assertTrue(alive(pid), "the child runs while its parent runs")
        starter.kill()
        starter.communicate()
        deadline = time.time() + 10
        while alive(pid) and time.time() < deadline:
            time.sleep(0.1)
        self.assertFalse(alive(pid), "the child ended with its parent")


def alive(pid: int) -> bool:
    try:
        state = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
    except OSError:
        return False
    return state != "Z"


if __name__ == "__main__":
    unittest.main()
