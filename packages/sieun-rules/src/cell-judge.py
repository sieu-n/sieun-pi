"""One Python process per judged ipython cell, for both AST checks of the tool_call guard (cell-judge.ts).

argv names the checks to run: "truncate" runs open-truncate.py's judge, "texts" runs cpu-burner-cell.py's texts. stdin is the cell, and the
last stdout line is {"refuse": <reason or null>, "texts": [...] or null}, with only the keys argv asked for. Until 12-06 each check ran
its own python3 with spawnSync on the worker's event loop, and at 12-05 23:18:22Z that held a Prime worker 6.1 s under box load.
"""
import importlib.util
import json
import os
import sys

HERE = os.path.dirname(os.path.realpath(__file__))


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, file))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main():
    code = sys.stdin.read()
    out = {}
    if "truncate" in sys.argv[1:]:
        out["refuse"] = load("open_truncate", "open-truncate.py").judge(code)
    if "texts" in sys.argv[1:]:
        try:
            out["texts"] = load("cpu_burner_cell", "cpu-burner-cell.py").texts(code)
        except SyntaxError:
            out["texts"] = None
    print(json.dumps(out))


if __name__ == "__main__":
    main()
