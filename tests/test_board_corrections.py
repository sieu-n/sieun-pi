import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[1]


def load_board():
    spec = importlib.util.spec_from_file_location("board_corrections_under_test", REPO / "skills/board/src/board/__init__.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def record(id, rule, **extra):
    return {"id": id, "at": "2026-10-12T06:01:43Z", "chat": {"id": "", "name": ""}, "words": f"words of {id}", "rule": rule,
            "enforcedBy": "brief", "ref": "x", "status": "active", "theme": ["wait"], "repeats": [], **extra}


class BoardCorrectionsTests(unittest.TestCase):
    """board.corrections("c47") reads the kept record once a merge folded c47 into it (chat-corrections.ts resolveCorrection)."""

    def test_a_folded_id_reads_its_kept_record(self):
        ledger = {"corrections": [
            record("c72", "Add no waiting rule.", status="reopened", mergedFrom=[{"id": "c47", "status": "active", "enforcedBy": "code", "ref": "y"}],
                   repeats=[{"at": "2026-10-12T06:01:43Z", "words": "words of c47"}]),
            record("c60", "A retired rule.", status="retired"),
        ]}
        with tempfile.TemporaryDirectory() as raw:
            agent = Path(raw)
            (agent / "browser-chat").mkdir()
            (agent / "browser-chat/corrections.json").write_text(json.dumps(ledger))
            with patch.dict(os.environ, {"PRIME_AGENT_CODING_AGENT_DIR": str(agent)}):
                board = load_board()
                with patch.object(board, "_chat_host", return_value=None):
                    folded = str(board.corrections("c47"))
                    self.assertTrue(folded.startswith("c47 was merged into c72"), folded)
                    self.assertIn("c72 [reopened] (took in c47) Add no waiting rule.", folded)
                    self.assertIn("repeated 2026-10-12T06:01:43Z: words of c47", folded)
                    self.assertTrue(str(board.corrections("c72")).startswith("c72 [reopened] (took in c47)"))
                    self.assertTrue(str(board.corrections("c60")).startswith("c60 [retired] A retired rule."))
                    self.assertTrue(str(board.corrections("c99")).startswith("No correction c99"))
                    self.assertIn("c72 (reopened) (took in c47) Add no waiting rule.", str(board.corrections()))


if __name__ == "__main__":
    unittest.main()
