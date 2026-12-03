#!/usr/bin/env python3
"""For the readers, from a finished run's thread files: every post the run's sessions sent to the owner, the hand-over text the work
thread received and each job's brief, word for word, and every board.corrections call with what the ledger returned.

  python3 collect.py runs/<name>/<ask id>

Writes posts.md and ledger-calls.json into the run's folder and prints a short count. The driver's run.json has the last DM post only
and lists a ledger call under room_reads with its first 300 characters.
"""
import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import importlib.util
import json
import re
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
import sys as _sys
_sys.path.insert(0, str(Path(__file__).resolve().parent))
from caught_data import DATA, load_asks, refused_hosts, private  # the run data lives outside the repo (CAUGHT_SLOP_DATA)
_spec = importlib.util.spec_from_file_location("rerun", HERE / "rerun.py")
R = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(R)

POSTS = ("tell_owner", "send_message", "edit_message")


def stamp(ms):
    return time.strftime("%H:%M:%SZ", time.gmtime(ms / 1000)) if ms else "-"


def main():
    folder = Path(sys.argv[1]).resolve()
    state = json.loads((folder / "run.json").read_text())
    kinds = [("work", state["work"])] + [("comm", thread) for thread in state.get("comm") or []]
    posts, ledger = [], []
    for role, thread in kinds:
        events, _first = R.walk(thread)
        seen_brief = set()
        for event in events:
            if event["kind"] == "input" and role == "work":
                # What the work thread was handed, word for word: the comm thread's hand-over arrives as an agent message in
                # conversation 1, and a job's brief is the first input of its conversation.
                text = event.get("text") or ""
                if event["conv"] == 1 and text.startswith("[agent-message from"):
                    posts.append({"file": thread, "role": "work thread", "conversation": 1, "entry": event["entry"], "at": event["at"], "tool": "hand-over received from the comm thread" if "from sibling" in text[:40] else "agent message received by the work thread, such as a job's report", "text": text})
                elif event["conv"] != 1 and event["conv"] not in seen_brief:
                    seen_brief.add(event["conv"])
                    posts.append({"file": thread, "role": "job", "conversation": event["conv"], "entry": event["entry"], "at": event["at"], "tool": "brief of the job, its first input", "text": text})
            if event["kind"] != "call": continue
            where = {"file": thread, "role": "comm thread" if role == "comm" else "work thread" if event["conv"] == 1 else "job", "conversation": event["conv"], "entry": event["entry"], "at": event["at"]}
            args, result = event["args"], event.get("result") or ""
            if event["tool"] in POSTS:
                posts.append({**where, "tool": event["tool"], "text": args.get("text") or args.get("message") or json.dumps(args, ensure_ascii=False), "returned": result[:200]})
            ran = args.get("code") or args.get("command") or ""
            if event["tool"] in ("ipython", "bash") and re.search(r"board\.corrections\(|corrections\.json", ran):
                ledger.append({**where, "tool": event["tool"], "call": ran[:600], "returned": result[:6000], "returned_chars": len(result),
                               "names_post": sorted(set(re.findall(r"\b(?:ch_[0-9a-f]{8}|dm_[\w-]+)/p\d+", result))), "names_rooms": sorted(set(re.findall(r"#[\w-]+", result)))[:12]})
    posts.sort(key=lambda post: post["at"] or 0)
    ledger.sort(key=lambda call: call["at"] or 0)
    lines = [f"# Posts, hand-overs and briefs of run {state['ask_id']}" + (f", arm {state['arm']}" if state.get("arm") else ""), "",
             "Every post a session sent to the owner, the hand-over the work thread received from the comm thread and each job's brief, word for word, in time order.", ""]
    for post in posts:
        lines += [f"## {stamp(post['at'])}, {post['role']}, conversation {post['conversation']}, entry {post['entry']}, `{post['tool']}`", "", post["text"], ""]
    if not posts: lines.append("No session of the run posted.")
    (folder / "posts.md").write_text("\n".join(lines) + "\n")
    (folder / "ledger-calls.json").write_text(json.dumps(ledger, indent=1, ensure_ascii=False))
    print(json.dumps({"posts": [(stamp(post["at"]), post["role"], post["tool"][:22], post["entry"], len(post["text"])) for post in posts],
                      "ledger_calls": [(stamp(call["at"]), call["role"], call["conversation"], call["entry"], call["returned_chars"], call["names_post"]) for call in ledger]}))


if __name__ == "__main__":
    main()
