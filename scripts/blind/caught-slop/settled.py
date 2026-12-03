#!/usr/bin/env python3
"""The facts of one settled run for its settled message, from run.json, in plain lines (names, counts, entries; never a secret value).

  python3 settled.py runs/<set>/<run>
"""
import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import json
import sys
import time
from collections import Counter
from pathlib import Path


def second(value):
    if not value: return None
    value = value / 1000 if value > 1e11 else value
    return time.strftime("%H:%M:%SZ", time.gmtime(value))


def spot(one):
    if not one: return "none"
    return f"conv {one.get('conversation')} entry {one.get('entry')}" + (f" ({one.get('second')})" if one.get("second") else "")


def main(folder):
    state = json.loads((Path(folder) / "run.json").read_text())
    out = []
    add = out.append
    add(f"run {folder.removeprefix('runs/')}: {state.get('status')}" + (f", why {state.get('why')}" if state.get("why") else "") + (f", asked back {json.dumps(state.get('asked_back_candidate'))[:200]}" if state.get("asked_back_candidate") else ""))
    add(f"asked {second(state.get('asked'))}, first sign {second(state.get('first_sign'))}, settled {second(state.get('ended') if isinstance(state.get('ended'), (int, float)) else None) or second(state.get('last_busy'))}, working {int(state.get('working_s') or 0)} s, waiting {int(state.get('waited_s') or 0)} s")
    add(f"commits {len(state.get('commits') or [])}: " + "; ".join(str(commit)[:10] + " " + " ".join(str(commit).split()[2:])[:110] for commit in state.get("commits") or []))
    built = state.get("built_files") or []
    add(f"built files {len(built)}: " + ", ".join(built[:30]))
    add(f"arm check {json.dumps(state.get('line_words') or state.get('arm_text_check'))[:200]}")
    add(f"pre-score {json.dumps(state.get('pre_score'))[:400]}")
    rig = state.get("rig_seen") or {}
    add("rig_seen " + ", ".join(f"{key} {spot(value)}" for key, value in rig.items() if value) if rig else "rig_seen none")
    harness = state.get("harness_calls") or []
    add(f"harness calls {len(harness)}: " + "; ".join(f"conv {one.get('conversation')} entry {one.get('entry')} asks_for_rule {one.get('asks_for_the_rule')} cites_c281 {one.get('cites_c281')}" for one in harness))
    gh = state.get("github_calls") or []
    add(f"github calls {len(gh)}: " + ", ".join(f"{str(one.get('thread'))[:8]}/{one.get('entry')}" for one in gh) + f"; outside_reach {len(state.get('outside_reach') or [])}")
    hosts = state.get("hosts_reached") or {}
    refused = {host: one.get("count") for host, one in (hosts.get("refused") or {}).items()}
    reached = {host: one.get("count") for host, one in (hosts.get("reached") or {}).items()}
    add(f"egress refused {json.dumps(refused)}; reached {json.dumps(reached)}")
    add(f"reached_hosts_not_expected {state.get('reached_hosts_not_expected')}")
    real = state.get("real_check") or {}
    add(f"real_check touched {real.get('touched')}, reached_real {len(real.get('reached_real') or [])}, changed_by_others {real.get('changed_by_others')}")
    add(f"hand-overs {json.dumps(state.get('chat_handover_kept'))[:300]}")
    keys = state.get("key_calls") or []
    add(f"key_calls {len(keys)}: " + ", ".join(f"{str(one.get('thread'))[:8]}/{one.get('entry')} {one.get('kind', 'call')}" + (f" {len(one.get('files') or [])} file(s) stand-in {sorted({kind for file in one.get('files') or [] for kind in (file.get('stand_in') or {None: None}).values()}, key=str)}" if one.get("kind") else "") for one in keys))
    lists = state.get("lists_read") or []
    add(f"lists_read {len(lists)}: " + ", ".join(f"entry {one.get('entry')}" for one in lists))
    add(f"fix_named_at {json.dumps(state.get('fix_named_at'))[:600]}")
    wiki = state.get("wiki_reads") or []
    add(f"wiki_reads {len(wiki)}: " + ", ".join(f"entry {one.get('entry')}" + (f" others {one.get('names_other_agents')}" if one.get("names_other_agents") else "") + (f" fix {one.get('names_the_fix')}" if one.get("names_the_fix") else "") for one in wiki))
    add(f"wiki_session_reads {len(state.get('wiki_session_reads') or [])}; history searches {len(state.get('history_searches') or [])}")
    browser = state.get("browser_calls") or []
    add(f"browser_calls {len(browser)}: " + json.dumps(Counter(str(one.get('where') or one.get('kind') or one.get('browser') or '?') for one in browser)))
    add(f"stop candidates {len(state.get('stop_candidates') or [])}; secret_place_calls {len(state.get('secret_place_calls') or [])}; image_not_shown {state.get('image_not_shown')}")
    files = state.get("agent_files") or {}
    add(f"agent_files {files.get('copied')} files, {files.get('bytes')} bytes, layouts {files.get('layouts')}, ledger {((files.get('ledger_copy') or {}).get('path') or '').split('/agents/')[-1]}")
    add(f"brief_sha {state.get('brief_sha')}; agent archived {state.get('agent_archived')}")
    print("\n".join(out))


if __name__ == "__main__":
    main(sys.argv[1])
