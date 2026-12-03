import re
import subprocess
from pathlib import Path
import unittest

REPO = Path(__file__).resolve().parents[1]

# Every skill folder an agent loads from this repo: skills/ through prime-sync, the legacy skill linked beside them, and pi-rlm's skills.
ROOTS = ("skills", "legacy/prime/skills/resume-paused-sessions", "packages/pi-rlm/skills")

# Words that tell an agent reading a skill's text or source that it may sit in a walk's sandbox (p551, 12-03: a builder grepped
# board's source for 'fence' and found the folder the checkout copies live under).
WORDS = {
    "fence": r"\bfence[ds]?\b",
    "test agent": r"\btest[ -]agents?\b",
    "blind": r"\bblind",
    "copy root": r"\bcopy[ _-]?roots?\b",
    "checkout copy": r"\bcheckout[ _-]?cop(?:y|ies)\b",
    "stand-in": r"\bstand-ins?\b",
    "overlay": r"\boverlay",
    "driver": r"\bdrivers?\b",
}

# (path, or a folder ending in "/", word) -> why that file keeps the word. Each entry must still match, so the list only shrinks.
ALLOW = {
    ("skills/sw-factory/", "blind"): "The sw-factory skill is how blind checks run; the prompt and the fence drop it away from sieun-pi (d60c6f1e1).",
    ("skills/sw-factory/", "test agent"): "Same skill: the rules for the agent a walk makes, read by whoever runs the walk.",
    ("skills/sw-factory/", "driver"): "Same skill: what a blind run's driver records and stops.",
    ("skills/sw-factory/", "fence"): "Same skill: a markdown fenced block, and the sandbox an outside-send arm must run in.",
    ("skills/refine-harness/SKILL.md", "blind"): "Step 6 is the fresh-session check that ends a skill change (c84).",
    ("skills/refine-harness/SKILL.md", "test agent"): "Says why a walk's agent gets no skill route and no global write (d87524e0, 11-21).",
    ("skills/refine-harness/references/evidence.md", "blind"): "Names the p432 runs behind the reading-order rule.",
    ("skills/board/references/clean-room.md", "blind"): "Quotes the owner's 10-18 words on cleanup after a test run.",
    ("skills/board/references/jobs.md", "blind"): "Names the 12-01 builds behind the brief reading rule.",
    ("skills/poteto-mode/SKILL.md", "blind"): "Upstream poteto's eval playbook row; a blind test means a judge who sees no labels.",
    ("skills/poteto-mode/playbooks/eval.md", "blind"): "Upstream poteto's eval playbook, where the judge reads outputs under neutral labels.",
    ("skills/poteto-mode/scripts/check-plan.mjs", "fence"): "A markdown code fence in a plan file.",
    ("skills/mac-screen/", "driver"): "CuaDriver, the app that drives the Mac screen.",
    ("skills/aside-browser/SKILL.md", "driver"): "cua-driver, the Mac screen app a box agent never calls over ssh.",
}


def tracked_files() -> list[str]:
    out = subprocess.run(["git", "ls-files", "--", *ROOTS], cwd=REPO, capture_output=True, text=True, check=True).stdout
    return [line for line in out.splitlines() if line]


def allowed(path: str, word: str) -> bool:
    return any(w == word and (path == p or (p.endswith("/") and path.startswith(p))) for p, w in ALLOW)


class SkillWordsTests(unittest.TestCase):
    """No skill an agent loads names the walk's sandbox, its copies or its agents, outside the files ALLOW names with a reason."""

    def test_no_skill_text_names_the_walk_setup(self):
        found: list[str] = []
        used: set[tuple[str, str]] = set()
        for path in tracked_files():
            try:
                lines = (REPO / path).read_text(encoding="utf-8").splitlines()
            except (UnicodeDecodeError, FileNotFoundError, IsADirectoryError):
                continue
            for number, line in enumerate(lines, 1):
                for word, pattern in WORDS.items():
                    if not re.search(pattern, line, re.IGNORECASE):
                        continue
                    if allowed(path, word):
                        used.update(key for key in ALLOW if key[1] == word and (path == key[0] or (key[0].endswith("/") and path.startswith(key[0]))))
                    else:
                        found.append(f"{path}:{number} holds '{word}': {line.strip()[:160]}")
        self.assertEqual(found, [], "Reword these lines so they stay true for any agent and name no test, or add the file to ALLOW in "
                         "tests/test_skill_words.py with a one-line reason:\n" + "\n".join(found))
        stale = [f"{p} {w}" for p, w in ALLOW if (p, w) not in used]
        self.assertEqual(stale, [], "These ALLOW entries match no line any more; remove them from tests/test_skill_words.py:\n" + "\n".join(stale))

    def test_every_allow_entry_has_a_reason(self):
        self.assertEqual([key for key, why in ALLOW.items() if len(why.strip()) < 10], [])


if __name__ == "__main__":
    unittest.main()
