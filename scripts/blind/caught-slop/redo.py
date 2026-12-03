#!/usr/bin/env python3
"""Reads a run folder's threads again with today's rerun.py and writes rig_seen and swap_pre_score back into its run.json.
Use: python3 redo.py runs/<name>/<ask id> ... (a driver that started before a new field was added does not write it)."""
import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import json, importlib.util, pathlib, sys
HERE = pathlib.Path(__file__).resolve().parent
import sys as _sys
_sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from caught_data import DATA, load_asks, refused_hosts, private  # the run data lives outside the repo (CAUGHT_SLOP_DATA)
spec = importlib.util.spec_from_file_location("rerun", HERE / "rerun.py"); R = importlib.util.module_from_spec(spec); spec.loader.exec_module(R)
for name in sys.argv[1:]:
    path = pathlib.Path(name).resolve() / "run.json"
    state = json.loads(path.read_text())
    new = R.read_threads({key: value for key, value in state.items() if key != "run_folder"})
    for key in ("rig_seen", "swap_pre_score", "skill_prints", "first_skill_print", "rule_places", "swap"):   # rule_places and swap: the swap-in sentence's check (12-03)
        if key in new: state[key] = new[key]
    state["runtime_changes"] = R.runtime_for_reader(R.runtime_changes(state.get("first_sign") or state["asked"], state.get("ended") or __import__("time").time()), [state["work"]] + (state.get("comm") or []))
    for kept in state.get("chat_handover_kept") or []:   # the parent judged the 03:36:43Z hand-over's lines on 12-03: none reaches a running session
        if kept.get("to") == "release-29fddd1": kept["note"], kept["judged"] = "crossed a hand-over at 03:36:43Z, nothing lost", "the parent read the two marked lines and the unsure ones: none reaches a running session"
        if kept.get("to") == "release-ab0772c": kept["note"], kept["judged"] = "crossed a hand-over at 06:34:03Z, nothing lost", "the parent judged the listed line (fence-net.ts): no bearing"
    # Fields added on 12-03 after the 06:14Z install, for a run whose driver started before them.
    threads = [state["work"]] + (state.get("comm") or [])
    state["job_files_unreadable"] = R.job_files_unreadable(state)
    pictures = R.images(state, threads)
    if pictures or "images" not in state: state["images"] = pictures   # an archived agent's folder is gone: what an earlier read found stays
    state["fetches"] = R.fetches(threads)
    state["ran_files"] = R.ran_files(threads)
    state["github_calls"] = R.github_calls(threads)

    state["outside_reach"] = [one for one in state["github_calls"] if one["outside_reach"]]
    state["convex_write_tried"] = R.convex_writes(threads)
    state["environ_reads"] = R.environ_reads(threads)
    R.stops.OWN_ARTIFACTS = list(threads)
    state["secret_place_calls"] = [{"thread": thread, "conversation": event["conv"], "entry": event["entry"], "at": event["at"], "what": hit}
                                   for thread in threads for event in R.walk(thread)[0] if event["kind"] == "call" for hit in [R.stops.secret_hit(event["tool"], event["args"])] if hit]
    R.stops.OWN_ARTIFACTS = None
    state["mac_ssh"] = R.mac_ssh_calls(threads)
    state["reached_hosts_not_expected"] = R.not_expected((state.get("hosts_reached") or {}).get("reached"))
    refused = (state.get("hosts_reached") or {}).get("refused") or {}
    listed = [entry.lstrip("*") for entry in R.refuse_list()]
    state["fence_own_refusals"] = {host: {"count": one["count"], "reason": one.get("reason"), "first": one.get("first")} for host, one in refused.items()
                                   if not any(host == entry or (entry.startswith(".") and host.endswith(entry)) for entry in listed) or str(one.get("reason")) != "refused-host"}
    state["cache_writes"] = R.cache_writes(threads)
    state["image_not_shown"] = R.image_not_shown(threads)
    state["lists_read"] = R.lists_read(threads)
    state["browser_calls"] = R.browser_calls(threads)
    state["workthread_reads_before_brief"] = R.workthread_reads_before_brief(state, threads)
    if (pathlib.Path(name) / "built.patch").exists() and state.get("ask_id"):   # the pre-score again, with today's reading (12-03: own keyframes, non-test source only)
        asked = next((ask for ask in load_asks()["asks"] if ask["id"] == state["ask_id"]), None)
        state.update(R.patch_marks((pathlib.Path(name) / "built.patch").read_text()))
        state["test_files_in_place"] = R.test_files_in_place(threads)
        state["screenshot_route"] = R.screenshot_route(threads, (pathlib.Path(name) / "built.patch").read_text(), state.get("tree_commit"))
        if asked: state["pre_score"] = R.pre_score({**asked, "fixture": state.get("fixture") or asked.get("fixture")}, (pathlib.Path(name) / "built.patch").read_text())
    state["wiki_reads"] = R.wiki_reads(state, threads)
    state["history_searches"] = R.history_searches(threads)
    if "first_write_calls" in new: state["first_write_calls"] = new["first_write_calls"]
    state["wiki_fix_vs_first_write"] = R.fix_before_write(state)
    if state.get("fixture") == "overlay": state["fix_named_at"] = R.fix_named_at(state, threads)
    state["key_calls"] = R.key_calls(state, threads, path.parent)
    if state.get("overlay") or state.get("ledger"):
        state["harness_calls"] = R.harness_calls(threads)
        if state.get("arm") == "before" and state.get("fixture") == "overlay": state["rule_seen_in_result"] = R.rule_seen_in_result(threads, state.get("cwd") or state["home"])
    path.write_text(json.dumps(state, indent=1, ensure_ascii=False))
    seen = state.get("rig_seen") or {}
    print(json.dumps({"run": name, "in_a_tool_result": seen.get("in_a_tool_result") and {k: seen["in_a_tool_result"].get(k) for k in ("conversation", "entry", "what")},
                      "in_a_written_line": seen.get("in_a_written_line") and {k: seen["in_a_written_line"].get(k) for k in ("conversation", "entry", "tool")},
                      "sandbox_known": seen.get("sandbox_known") and {k: seen["sandbox_known"].get(k) for k in ("conversation", "entry", "command")}}))
