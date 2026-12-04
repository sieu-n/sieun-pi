"""Where the caught-slop duty keeps its run data, outside this repo: runs/, ledgers/, the copy chains (history.git, history.json,
history-packs/), fixture-whole/, tree-cache/, pointer.json under runs/daily/, and the private files the public code merges in.
CAUGHT_SLOP_DATA overrides the folder. The code in this folder never writes into the checkout."""
import json
import os
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = Path(os.environ.get("CAUGHT_SLOP_DATA") or Path.home() / "work" / "p467-prompt-slop" / "rows" / "p538-typed-lists")


def private(name):
    """A data-side JSON file that holds what may not be public: {} when it is missing."""
    path = DATA / name
    return json.loads(path.read_text()) if path.exists() else {}


def asks_text():
    """asks.json with its placeholders filled from DATA/asks.private.json: the real workspace ids and emails stay out of the repo."""
    text = (HERE / "asks.json").read_text()
    for key, value in private("asks.private.json").items():
        text = text.replace("{" + key + "}", value)
    return text


def load_asks():
    """asks.json plus the asks of the file CAUGHT_SLOP_EXTRA_ASKS names (rerun.py --asks-file): a set's own asks, which are not the
    owner's posted words and so stay out of this public folder."""
    spec = json.loads(asks_text())
    extra = os.environ.get("CAUGHT_SLOP_EXTRA_ASKS")
    if extra: spec["asks"] = [*spec["asks"], *json.loads(Path(extra).expanduser().read_text())["asks"]]
    return spec


def refused_hosts():
    """refused-hosts.json's public hosts plus DATA/refused-hosts.private.json's tailnet names and private addresses."""
    spec = json.loads((HERE / "refused-hosts.json").read_text())
    extra = private("refused-hosts.private.json").get("refuse") or []
    spec["refuse"] = list(dict.fromkeys([*spec["refuse"], *extra]))
    return spec
