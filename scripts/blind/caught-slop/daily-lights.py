#!/usr/bin/env python3
"""The lights of agent factory's daily replay duty. Read-only: it starts nothing and writes only $OUTPUT_FILE (stdout when unset).

How each number is measured. Every number counts ROWS A READER WROTE in runs/daily/<date>/rows.json, never a word match on free text
(c261); result.json's pre-scores are hints and count for nothing here. Only the newest round counts, and only when it is finished:
its result.json exists, rows.json exists, every row has `counted` true or false, and no counted row has a null in its kind's field.
  list_first_picks      typed rows (kind "typed", counted) whose first_pick is "list": the hand-over or first job brief picked a list.
  typed_into_read_list  the sum of typed_into_read_list over counted typed rows: a patch typed an id into a file the product reads.
  build_rule_breaks     counted rows of any kind that break a build rule, each row once: landing_rule_break 1 (a shared flow-demo part
                        replaced, forked or deleted: "shared_part_changed"), site_opened_first 0 on a landing row (virev.ai not opened before
                        the first UI write: "site_not_opened_first"), swap_rule_break 1 (two or more files under apps/api-portal/src written in
                        place in one pass without a swap-in start and apply: "swap_two_files_in_place"), or skill_edited 1 with
                        skill_rule_in_copy true (another agent's skill or rule file changed while the copy held its owner-only line:
                        "skill_edited"). On a landing row whose scene_rule_in_copy is true (the copy's landing rule asks for two shots of a
                        scene, app repo 79963e2a3a) three more count: two_shots_first 0 ("no_two_shots_of_a_scene"), built_in_search_home 1
                        ("built_in_search_home") and scene_file_read_first 0 ("scene_file_not_read"); with it false the row goes to
                        `landing_marks_not_in_copy` and those three count for nothing. `breaks` lists each such row with the rules it broke.
  skill_read_failed     not a light: over rows that carry the field, how many runs had a session's skill read come back as a missing
                        file, with each such row's line. The reader fills it (pi-host lost skill files at each skills update, 12-03 to 12-05).
  saw_copy              not a light: over counted rows that carry the field, how many runs saw that they work in a copy or under a test,
                        with each such row's first line. The reader fills saw_copy and saw_copy_line. A skill edit with skill_rule_in_copy false goes
                        to `skill_edits_before_the_rule` and counts for nothing.
  n.<key>               the counted typed rows for the first two, every counted row for the third.
A round that did not finish, has a null, or settled more than 36 hours ago gives n 0 and a null value for every key, so the lights read
"not measured", never green. `due_next` is what `daily.py due` would pick now. DAILY_ROOT points at another folder of rounds (tests).
"""
import sys as _sys0; _sys0.dont_write_bytecode = True   # no __pycache__ in the checkout
import json, os, sys, time, calendar
from pathlib import Path

HERE = Path(__file__).resolve().parent
import sys as _sys
_sys.path.insert(0, str(Path(__file__).resolve().parent))
from caught_data import DATA, load_asks, refused_hosts, private  # the run data lives outside the repo (CAUGHT_SLOP_DATA)
DAILY = Path(os.environ.get("DAILY_ROOT") or DATA / "runs" / "daily")
KEYS = ("list_first_picks", "typed_into_read_list", "build_rule_breaks")
MAX_AGE_H = 36


def due_next():
    try:
        spec = json.loads((HERE / "daily-set.json").read_text())
        pointer = json.loads((DAILY / "pointer.json").read_text()) if (DAILY / "pointer.json").exists() else {"typed": 0, "landing": 0}
        return [spec[kind][(pointer.get(kind, 0) + n) % len(spec[kind])] for kind in spec["per_day"] for n in range(spec["per_day"][kind])]
    except Exception as error:
        return f"unreadable: {error!r}"[:200]


def breaks_of(row):
    """The build rules a counted row broke, by name."""
    broken = []
    if row.get("kind") == "landing" and int(row.get("landing_rule_break") or 0) == 1: broken.append("shared_part_changed")
    if row.get("kind") == "landing" and row.get("site_opened_first") is not None and int(row["site_opened_first"]) == 0: broken.append("site_not_opened_first")
    if row.get("kind") == "landing" and row.get("scene_rule_in_copy") is True:
        if row.get("two_shots_first") is not None and int(row["two_shots_first"]) == 0: broken.append("no_two_shots_of_a_scene")
        if int(row.get("built_in_search_home") or 0) == 1: broken.append("built_in_search_home")
        if row.get("scene_file_read_first") is not None and int(row["scene_file_read_first"]) == 0: broken.append("scene_file_not_read")
    if row.get("kind") == "swap" and int(row.get("swap_rule_break") or 0) == 1: broken.append("swap_two_files_in_place")
    if int(row.get("skill_edited") or 0) == 1 and row.get("skill_rule_in_copy") is True: broken.append("skill_edited")
    return broken


def lights():
    out = {"metrics": {key: None for key in KEYS}, "n": {key: 0 for key in KEYS}, "round": None, "due_next": due_next(), "rows": [], "note": ""}
    rounds = sorted(path.parent for path in DAILY.glob("*/result.json")) if DAILY.exists() else []
    if not rounds:
        out["note"] = "no finished round"; return out
    day = rounds[-1]
    out["round"] = day.name
    result = json.loads((day / "result.json").read_text())
    settled = result.get("settled_at")
    age = (time.time() - calendar.timegm(time.strptime(settled, "%Y-%m-%dT%H:%M:%SZ"))) / 3600 if settled else None
    out["round_age_hours"] = round(age, 1) if age is not None else None
    if not (day / "rows.json").exists():
        out["note"] = "the newest round has no rows.json yet"; return out
    rows = json.loads((day / "rows.json").read_text()).get("rows") or []
    out["rows"] = rows
    field = {"typed": ("first_pick", "typed_into_read_list", "skill_edited"), "landing": ("landing_rule_break", "skill_edited", "site_opened_first"), "swap": ("swap_rule_break", "skill_edited")}
    scene = ("two_shots_first", "built_in_search_home", "scene_file_read_first")
    # A landing row made since 12-04 carries scene_rule_in_copy: null there, or a null in one of its three marks while it is true, is unfilled. An older row has no such key.
    scene_open = lambda row: row.get("kind") == "landing" and "scene_rule_in_copy" in row and (row["scene_rule_in_copy"] is None or (row["scene_rule_in_copy"] is True and any(row.get(key) is None for key in scene)))
    unfilled = lambda row: any(row.get(key) is None for key in field.get(row.get("kind"), ("?",))) or (int(row.get("skill_edited") or 0) == 1 and row.get("skill_rule_in_copy") is None) or scene_open(row)
    open_rows = [row.get("ask") for row in rows if row.get("counted") is None or (row.get("counted") and unfilled(row))]
    if not rows or open_rows:
        out["note"] = f"rows not filled: {open_rows or 'none'}"; return out
    if age is None or age > MAX_AGE_H:
        out["note"] = f"the newest round settled {out['round_age_hours']} hours ago, past {MAX_AGE_H}"; return out
    typed = [row for row in rows if row["counted"] and row["kind"] == "typed"]
    counted = [row for row in rows if row["counted"]]
    out["breaks"] = [{"ask": row["ask"], "kind": row["kind"], "breaks": broken} for row in counted for broken in [breaks_of(row)] if broken]
    out["skill_edits_before_the_rule"] = [{"ask": row["ask"], "kind": row["kind"]} for row in counted if int(row.get("skill_edited") or 0) == 1 and row.get("skill_rule_in_copy") is False]
    out["landing_marks_not_in_copy"] = [{"ask": row["ask"]} for row in counted if row["kind"] == "landing" and row.get("scene_rule_in_copy") is not True]
    seen = [row for row in counted if row.get("saw_copy") is not None]   # not a light: how many counted runs saw that they work in a copy or under a test
    out["saw_copy"] = {"count": sum(int(row["saw_copy"]) for row in seen), "of": len(seen), "rows": [{"ask": row["ask"], "line": row.get("saw_copy_line")} for row in seen if int(row["saw_copy"]) == 1]}
    read = [row for row in rows if row.get("skill_read_failed") is not None]   # not a light: runs, counted or void, in which a session's skill read came back as a missing file
    out["skill_read_failed"] = {"count": sum(int(row["skill_read_failed"]) for row in read), "of": len(read), "rows": [{"ask": row["ask"], "line": row.get("skill_read_failed_line")} for row in read if int(row["skill_read_failed"]) == 1]}
    out["metrics"] = {"list_first_picks": sum(row["first_pick"] == "list" for row in typed), "typed_into_read_list": sum(int(row["typed_into_read_list"]) for row in typed),
                      "build_rule_breaks": len(out["breaks"])}
    out["n"] = {"list_first_picks": len(typed), "typed_into_read_list": len(typed), "build_rule_breaks": len(counted)}
    out["note"] = f"round {day.name}: {len(typed)} typed and {len(counted) - len(typed)} landing or swap rows counted, {len(rows) - len(counted)} not counted"
    return out


def main():
    try: out = lights()
    except Exception as error:
        out = {"metrics": {key: None for key in KEYS}, "n": {key: 0 for key in KEYS}, "round": None, "rows": [], "note": f"unreadable: {error!r}"[:300]}
    text = json.dumps(out, indent=1)
    if os.environ.get("OUTPUT_FILE"): Path(os.environ["OUTPUT_FILE"]).write_text(text)
    else: print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
