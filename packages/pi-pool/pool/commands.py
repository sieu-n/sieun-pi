"""pin, unpin, switch, config, set, log, use, priority, and the usage refresh."""
import json, os, sys, time

from . import base, registry, sched, usage, vending, status_view, limited, limit_resets


def cmd_pin(rest):
    f = status_view.parse_flags(rest)
    provider, positional = f["provider"], f["positional"]
    if not positional:
        raise SystemExit("usage: pi-pool pin <email> [--provider <p>]")
    accounts = registry.load_index(provider)
    account = registry.find_account(accounts, positional[0])
    if account is None:
        known = ", ".join(a.label for a in accounts)
        raise SystemExit(f"{positional[0]} is not in the {provider} pool ({known})")
    with limited.pool_lock():
        state = registry.load_state()
        if state["providers"][provider].get("pin") == account.id:
            print(f"already pinned: {account.label}")
            return 0
        vending.IntentWriter(state).set_pool_pin(provider, account.id)
        base.save_json(base.STATE, state)
    base.log("pin", provider=provider, account=account.label)
    print(f"pinned: every {provider} request now vends {account.label} "
          f"(release with: pi-pool unpin --provider {provider})")
    return 0


def cmd_unpin(rest):
    f = status_view.parse_flags(rest)
    provider = f["provider"]
    with limited.pool_lock():
        state = registry.load_state()
        was = state["providers"][provider].get("pin")
        if not was:
            print(f"nothing pinned for {provider}")
            return 0
        vending.IntentWriter(state).clear_pool_pin(provider)
        base.save_json(base.STATE, state)
    base.log("unpin", provider=provider, account=was)
    print(f"unpinned {was}; each session keeps its own account again ({provider})")
    return 0


def cmd_switch(rest):
    """This session's next request leaves the account it is on for the best
    account that takes it now (R2-R4); with none, it stays."""
    f = status_view.parse_flags(rest)
    provider = f["provider"]
    with limited.pool_lock():
        state = registry.load_state()
        key = status_view.session_key_for(f["session"], state)
        tree = sched.tree_for(state, key, provider)
        if tree.pin or tree.pool_pin:
            raise SystemExit("Manual mode stays pinned; select Auto (pi-pool use --follow) before switching")
        current = tree.current if key else None
        if current is None:
            print(f"no {provider} account on file for this session; nothing to switch from")
            return 2
        vending.IntentWriter(state).leave(key, provider, current, time.time())
        base.save_json(base.STATE, state)
    base.log("switch_asked", provider=provider, session=key.key, account=current)
    print(f"the next {provider} request of this session moves off {current}")
    return 0


def cmd_config(rest=()):
    print(json.dumps(base.config(), indent=2))
    return 0


def setter():
    """Who runs `pi-pool set` when it has no --by: the Prime session that runs it, else the parent pid."""
    if os.environ.get(base.SESSION_ENV):
        return "Prime session " + os.environ[base.SESSION_ENV]
    return f"a shell outside Prime (parent pid {os.getppid()})"


def cmd_set(rest):
    rest = list(rest)
    by = None
    if "--by" in rest:
        i = rest.index("--by")
        by = rest[i + 1] if i + 1 < len(rest) else None
        del rest[i:i + 2]
    if len(rest) != 2 or (by is not None and not by.strip()):
        raise SystemExit("usage: pi-pool set <key> <value> [--by <who>]")
    key, value = rest
    if key not in base.DEFAULTS:
        raise SystemExit(f"unknown key {key}; known: {', '.join(sorted(base.DEFAULTS))}")
    d = base.DEFAULTS[key]
    if isinstance(d, bool):
        val = value.lower() in ("1", "true", "yes", "on")
    elif isinstance(d, int):
        val = int(value)
    elif isinstance(d, float):
        val = float(value)
    elif isinstance(d, list):
        val = [s for s in value.split(",") if s]
    elif isinstance(d, dict):
        val = json.loads(value)
        if not isinstance(val, dict):
            raise SystemExit(f"{key} takes a JSON object, like {json.dumps(d)}")
    else:
        val = value
    if key in base.CHOICES and val not in base.CHOICES[key]:
        raise SystemExit(f"{key} takes one of {', '.join(base.CHOICES[key])}, not {value!r}")
    cur = base.load_json(base.CONFIG, {}) or {}
    was, by = base.config().get(key), by or setter()
    cur[key] = val
    cur.setdefault("set_by", {})[key] = {"by": by, "at": round(time.time())}
    base.save_json(base.CONFIG, cur)
    base.log("set", key=key, value=val, was=was, by=by)
    print(f"{key} = {json.dumps(val)} (in {base.CONFIG})")
    return 0


def cmd_log(rest):
    n = int(rest[0]) if rest else 20
    try:
        entries = open(base.LOG).readlines()[-n:]
    except FileNotFoundError:
        entries = []
    sys.stdout.write("".join(entries))
    return 0


def write_key(f, state):
    """The tree a CLI write names: --session, else this process's tree. A tree
    with no record yet is accepted only as a full uuid with --new-session (`use`)
    or always (`priority`), since the hook keys a tree by its root uuid and a
    record under that uuid applies from the tree's first request."""
    key = status_view.session_key_for(f["session"], state)
    if key is None and base.SESSION_UUID_RE.fullmatch(f["session"] or ""):
        key = registry.SessionKey(f["session"], f["session"], None)
    if key is None:
        if f["session"] is not None:
            print(f"--session {f['session']} matches no known session")
        else:
            print("no session id in this environment. Run this inside a Prime Agent "
                  "session, or pass --session <id>.")
    return key


def cmd_use(rest):
    f = status_view.parse_flags(rest)
    provider, positional = f["provider"], f["positional"]
    with limited.pool_lock():
        state = registry.load_state()
        known = status_view.session_key_for(f["session"], state)
        if known is None and f["session"] is not None and not f["new_session"]:
            print(f"--session {f['session']} matches no known session")
            return 2
        key = write_key(f, state)
        if key is None:
            return 2
        rec = state["sessions"].get(key.key, {})
        prev_pin = (rec.get("pins") or {}).get(provider)

        if f["follow"]:
            if not prev_pin:
                print("already following the pool")
                return 0
            vending.IntentWriter(state).clear_pin(key, provider)
            base.save_json(base.STATE, state)
            base.log("use", session=key.key, provider=provider, account=None,
                     previous=prev_pin["account_id"])
            print(f"following the pool ({provider})")
            return 0

        if not positional:
            raise SystemExit("usage: pi-pool use <email|id> [--follow] [--new-session]")
        try:
            accounts = registry.load_index(provider)
        except Exception as e:
            print(f"cannot load the {provider} pool: {e}")
            return 2
        account = registry.find_account(accounts, positional[0])
        if account is None:
            known = ", ".join(a.label for a in accounts)
            print(f"{positional[0]} is not in the {provider} pool ({known})")
            return 2
        if prev_pin and prev_pin["account_id"] == account.id:
            print(f"already on {account.label}")
            return 0
        vending.IntentWriter(state).set_pin(key, provider, account.id, "cli", time.time())
        base.save_json(base.STATE, state)
        base.log("use", session=key.key, provider=provider, account=account.label,
                 previous=prev_pin["account_id"] if prev_pin else None)
        print(f"{account.label} selected for this session tree in Manual mode; "
              "requests stay pinned until you select Auto (pi-pool use --follow)")
        return 0


def cmd_priority(rest):
    """R7: `pi-pool priority high|normal|low [--label] [--session id]` sets the tree's class.
    One class per tree, whatever the provider. --label says the class is the owner's
    sidebar label, which the turn queue gives the tree's child sessions too."""
    labeled = "--label" in rest
    f = status_view.parse_flags([tok for tok in rest if tok != "--label"])
    positional = f["positional"]
    if len(positional) != 1 or positional[0] not in sched.PRIORITIES:
        raise SystemExit("usage: pi-pool priority high|normal|low [--label] [--session <id>] [--provider <p>]")
    with limited.pool_lock():
        state = registry.load_state()
        key = write_key(f, state)
        if key is None:
            return 2
        prev = (state["sessions"].get(key.key) or {}).get("priority") or "normal"
        now = time.time()
        vending.IntentWriter(state).set_priority(key, positional[0], now, labeled)
        # A class change moves the tree in line: a tree that drops one opens its cell to the trees now ahead of it, and a
        # tree that gains one may take an earlier cell. Each tree in line that would get an earlier cell is booked into
        # it in order and woken (`refill`). On 10-29 01a11d24 went from normal to high at 04:02:26Z and slept until its 04:24:00Z cell,
        # while high trees that parked after it entered claude-virev10 from 04:06Z.
        if positional[0] != prev:
            cfg = base.config()
            for provider, wait in ((state["sessions"][key.key].get("wait") or {}).items()):
                if wait.get("account") and wait["slot_at"] > now + vending.OWN_CELL_EARLY_SEC:
                    vending.refill(state, provider, wait["account"], registry.load_index(provider), cfg, now)
        base.save_json(base.STATE, state)
    vending.flush_wakes()
    if prev != positional[0]:
        base.log("priority", session=key.key, priority=positional[0], previous=prev)
    print(f"{key.key}: {positional[0]}")
    return 0


def cmd_refresh(rest):
    """Read usage now for every account, or for the named ones (pool/usage.py).
    It skips no account for having been read recently and sends each read even
    while a rate limit the usage endpoint set earlier runs (owner, #sw-factory-build
    p249, 11-28: "don't reject this manual refreshes"). Each Claude read asks for the
    account's banked resets in the same request (usage.fetch_usage). --background,
    which the hook's read of an unsampled account passes, waits out that rate limit
    and reads no resets.
    It writes only the index's usage figures and the reset cache and moves no
    session or pin.
    --stream prints each event as one JSON line while the reads run; --json
    prints one report at the end. Never prints a credential."""
    stream, background = "--stream" in rest, "--background" in rest
    f = status_view.parse_flags([tok for tok in rest if tok not in ("--stream", "--background")], provider_default=None)
    as_json = f["json"] or stream

    def fail(msg):
        print(json.dumps({"event": "error", "message": msg} if stream else {"error": msg}) if as_json else msg, flush=True)
        return 1

    if f["provider"] is not None and f["provider"] not in base.PROVIDERS:
        return fail(f"unknown provider {f['provider']}")
    if f["positional"] and f["provider"] is None:
        return fail("name the provider with --provider when choosing accounts")
    selection = {}
    for provider in [f["provider"]] if f["provider"] else list(base.PROVIDERS):
        if not f["positional"]:
            selection[provider] = None
            continue
        try:
            accounts = registry.load_index(provider)
        except Exception as e:
            return fail(f"cannot load the {provider} pool: {e}")
        ids = []
        for sel in f["positional"]:
            account = registry.find_account(accounts, sel)
            if account is None:
                return fail(f"{sel} is not in the {provider} pool")
            ids.append(account.id)
        selection[provider] = ids

    rows = {provider: [] for provider in selection}

    def emit(event):
        if event.get("event") == "read":
            rows[event["provider"]].append({k: event.get(k) for k in ("id", "email", "label", "ok", "reason", "retry_at", "usage_at", "plan_block")})
        if stream:
            print(json.dumps(event), flush=True)
        elif not as_json and event.get("event") == "read":
            print(f"{event['provider']:14s} {event.get('label') or event.get('id')}  {'read' if event.get('ok') else event.get('reason')}", flush=True)

    errors = usage.read_many(selection, emit, manual=not background)
    failed = [r["label"] or r["id"] for provider_rows in rows.values() for r in provider_rows if not r["ok"]]
    base.log("usage_refresh", providers=list(selection), accounts=sum(len(r) for r in rows.values()), failed=failed, errors=errors)
    for provider, provider_rows in rows.items():
        vending.book_opened(provider, [r["id"] for r in provider_rows if r["ok"]])
    # A read the profile answered (plan_block) needs no probe: the profile is what the probe would ask.
    failed_claude = {r["id"] for r in rows.get("anthropic", []) if not r["ok"] and not r["plan_block"]}
    # An account read while its organization cooldown still runs has its seat or plan back, so the click runs the
    # check that frees it now. Left to the sampler, the account served up to a minute after the click.
    returned = usage.refused_by_org([r["id"] for r in rows.get("anthropic", []) if r["ok"]], time.time())
    if failed_claude | returned:
        vending.probe_failed_reads(failed_claude | returned)
    if stream:
        print(json.dumps({"event": "end"}), flush=True)
    elif as_json:
        print(json.dumps({"providers": rows, **({"errors": errors} if errors else {})}, indent=2))
    else:
        for provider, message in errors.items():
            print(f"{provider:14s} {message}")
    return 1 if errors else 0
