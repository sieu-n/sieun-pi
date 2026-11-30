"""Usage math, accounts and session keys, account index loading, and state.json load."""
import collections, dataclasses, json, os, re, time

from . import base


# ------------------------------------------------------------- usage math
SESSION_WINDOW_MAX_SEC = 6 * 3600
# `pi-pool sample` reads every account at least every SAMPLE_MAX_SEC (usage.sample_interval),
# so a 5h sample older than STALE_USAGE_SEC is one nobody reads: any account while the
# sampler is down.
SAMPLE_MAX_SEC = 15 * 60
STALE_USAGE_SEC = 20 * 60
# A `pi-pool refresh` read has landed or failed by then.
REFRESH_TIMEOUT_SEC = 180


def live_pct(window, now):
    """A window's usable-against percentage NOW: a cached reset that has passed
    means the window is empty again
    (never a block reason), and a NULL reset self-bounds at sampledAt + the
    window's own duration so a stale snapshot cannot block forever."""
    if not window:
        return 0
    pct = window.get("usedPercentage") or 0
    resets = window.get("resetsAt")
    now_ms = now * 1000
    if resets is not None:
        return 0 if resets <= now_ms else pct
    secs = window.get("windowSeconds")
    if secs is not None and now_ms >= (window.get("sampledAt") or 0) + secs * 1000:
        return 0
    return pct


def is_session_window(window):
    """A session window is classified by duration, never by position."""
    secs = window.get("windowSeconds")
    return secs is not None and secs <= SESSION_WINDOW_MAX_SEC


def session_window(account):
    """The unnamed session (5h) window."""
    return next((w for w in account.get("windows") or []
                 if w.get("name") is None and is_session_window(w)), None)


def usage_unsampled(a, now):
    """R2: the account's 5h figure is older than STALE_USAGE_SEC, so it says nothing
    about the trees that entered since. On 2026-10-13 the Virev team seat's sample was
    31.6 h old, read as 0%, and the seat took 9 trees from 22:40 to 22:56 KST before
    Anthropic refused it at 23:04."""
    window = session_window({"windows": a.windows})
    return window is not None and now - (window.get("sampledAt") or 0) / 1000 > STALE_USAGE_SEC


def weekly_window(account):
    """The longest unnamed non-session window."""
    rows = [w for w in account.get("windows") or []
            if w.get("name") is None and not is_session_window(w)]
    return max(rows, key=lambda w: w.get("windowSeconds") or 0) if rows else None


def usage_pct(account, now):
    """(session %, weekly %) from an index account's unnamed windows."""
    return live_pct(session_window(account), now), live_pct(weekly_window(account), now)


def family_tokens(name):
    """A model or limit name as tokens: lowercase, split on space, dot and dash."""
    return [t for t in re.split(r"[\s.-]+", name.strip().lower()) if t]


def gated_pct(account, cfg, now):
    """Worst live per-model cap among the gated families (switch_models), over
    the index's NAMED windows."""
    families = [f.lower() for f in cfg["switch_models"]]
    worst = 0
    for w in account.get("windows") or []:
        name = w.get("name")
        if name is not None and any(f in family_tokens(name) for f in families):
            worst = max(worst, live_pct(w, now))
    return worst


def model_gated(model_id, cfg):
    """Whether a model belongs to a gated family (switch_models): claude-fable-5-1
    is gated by the fable cap, claude-opus-5-5 is not."""
    return any(f.lower() in family_tokens(model_id) for f in cfg["switch_models"])


def with_models(accounts, models, cfg):
    """Fit the accounts to the models the tree runs. A tree that runs no gated model
    has the per-model cap lifted; no known model keeps the cap, since an unknown
    session may be on Fable. An account marks the first of the tree's models it
    cannot serve as `unserved`: its provider's model list leaves the model out, or
    the provider refused the model on it (`pi-pool refused`). On 10-28 from 06:03Z
    to 06:41Z the free codex account ungsugoe5 took two gpt-6-astra trees, and each
    turn failed in about 2 s with "The 'gpt-6-astra' model is not supported when
    using Codex with a ChatGPT account"."""
    models = [m for m in models or () if m]
    lift = bool(models) and not any(model_gated(m, cfg) for m in models)
    out = []
    for a in accounts:
        unserved = next((m for m in models if m in a.refused_models
                         or (a.models is not None and m not in a.models)), None)
        out.append(dataclasses.replace(a, gate_off=a.gate_off or lift, unserved=unserved) if lift or unserved else a)
    return out


def tree_records(state, key):
    """The records one session tree owns: the one under its key, then any record
    the same worker wrote before its descriptor named the tree uuid. A new
    worker's session_start runs before the daemon writes rootSessionId, so
    `pi-pool model` files the model under the short active id while the first
    request already resolves the uuid (seen 2026-09-28 on 01a0e55b)."""
    if key is None:
        return []
    sessions = state["sessions"]
    recs = [sessions[key.key]] if key.key in sessions else []
    if key.active_id:
        sessions.get(key.active_id)  # brings an archived record filed under the short id back for the scan below
        recs += [rec for k, rec in sessions.items()
                 if k != key.key and not rec.get("uuid") and rec.get("active_id") == key.active_id]
    return recs


def model_seen(entry):
    """When a model entry's session last showed it ran: the last request that named it (`seen`), else its record time."""
    return entry.get("seen") or entry.get("at") or 0


def model_live(entry, cfg, now):
    """Whether a model entry's session still runs. An entry with a worker pid lives while the worker does. An entry the
    durable provider's requests keep (`seen`, vending.note_model) lives while its session asked within
    active_session_sec, the window a vend counts as running. Any other entry lives until pin_ttl_sec."""
    if entry.get("pid") is not None:
        return pid_alive(entry["pid"])
    if "seen" in entry:
        return now - entry["seen"] <= cfg["active_session_sec"]
    return True


def prune_models(rec, cfg, now):
    """Drop a record's model entries older than pin_ttl_sec. Returns whether anything changed."""
    changed = False
    models = rec.get("models") or {}
    for provider in list(models):
        entries = models[provider] or {}
        for source in [s for s, e in entries.items() if now - model_seen(e) > cfg["pin_ttl_sec"]]:
            del entries[source]
            changed = True
        if not entries:
            del models[provider]
            changed = True
    return changed


def session_models(state, key, provider, cfg, now):
    """The models the live sessions of one tree run on this provider, as the
    /account extension (`pi-pool model`) and the durable provider's requests
    (vending.note_model) recorded them. An ended entry no longer counts. On 11-16
    from 22:10Z to 23:00Z 01a1164b, 01a11af8 and 01a189ec, which ran Opus, parked
    40 to 48 min for claude21 while claude22, whose Fable cap read 100%, took later
    trees, since each tree still listed claude-fable-5-2 for two subagents that
    recorded it on 11-10 in a worker long gone. On 11-30 pi-durable:72ba1ed2, high
    and on Opus, waited for claude-virev2 from 21:40Z, since its record held 309
    claude-fable-5-2 entries of ended sub-sessions, some 20 days old.

    A tree with no live entry is judged by the model its sessions recorded last: a
    tree whose run waits in Prime's credential wait has no worker, and its worker's
    session_shutdown cleared its entries. On 11-30 from 19:46Z to 20:48Z 01a2291c,
    01a2291e, 01a22caa, 01a22c4e and 01a22cc1, which ran Opus, asked with room [] and
    waited 38 to 60 min under the Fable cap while claude-virev5, 14 and 15 had room
    for Opus, until a new worker recorded the model again."""
    recs = tree_records(state, key)
    entries = [e for rec in recs for e in (((rec.get("models") or {}).get(provider)) or {}).values()
               if now - model_seen(e) <= cfg["pin_ttl_sec"]]
    live = [e.get("model") for e in entries if model_live(e, cfg, now)]
    if live:
        return live
    known = entries + [rec["last_model"][provider] for rec in recs if provider in (rec.get("last_model") or {})]
    last = max(known, key=model_seen, default=None)
    return [last["model"]] if last and now - model_seen(last) <= cfg["pin_ttl_sec"] else []


def fmt_dur(sec):
    """Compact countdown (4d22h / 3h39m / 42m)."""
    if sec is None:
        return "-"
    sec = int(sec)
    if sec < 60:
        return "<1m"
    d, r = divmod(sec, 86400)
    h, r = divmod(r, 3600)
    m = r // 60
    if d:
        return f"{d}d{h}h"
    if h:
        return f"{h}h{m}m"
    return f"{m}m"


def reset_in(window, now):
    """Seconds until a window's cached reset; None when unset or already
    passed (live_pct reads both as an empty window: 0% and no ETA)."""
    resets = (window or {}).get("resetsAt")
    if resets is None:
        return None
    left = resets / 1000 - now
    return left if left > 0 else None


# ============================================================ v2 domain model
# state.json v2. One file, one writer per key space: intent (pins) is written
# only by the CLI, observation (vends, cooldowns) only by the hook, and
# truth (usage, needs-reauth) is never written here at all - it is read from
# the account indexes on every request. "A pin exists but its account cannot
# serve" is derived per request and never stored, so it heals itself.
Keychain = collections.namedtuple("Keychain", "service")
CredFile = collections.namedtuple("CredFile", "path")


@dataclasses.dataclass(frozen=True)
class Account:
    """One pooled account, whichever index it came from. The picker, the
    resolver and the renderer see only this shape."""
    provider: str
    id: str
    email: str
    needs_reauth: bool
    session_pct: int
    weekly_pct: int
    gated_pct: int
    cred: object
    plan: str = ""
    tier: str = ""
    windows: tuple = ()
    usage_at: float = 0
    # Epoch seconds before which the usage endpoint refuses a read of this account (its 429's retry time); 0 when none.
    usage_retry_at: float = 0
    # Epoch seconds of the last usage read when it failed, the latest read being a failure; 0 otherwise.
    read_failed_at: float = 0
    # What the provider answered that last failed read, in plain words (usage.read_account); None after a good read.
    read_error: "str | None" = None
    # Why Anthropic's profile says it refuses the account: base.PLAN_UNPAID, PLAN_CANCELED or PLAN_NO_SEAT; None when
    # the last usage read landed or the profile named no reason.
    plan_block: "str | None" = None
    # Epoch seconds at which the pool first read the plan in that state, and Anthropic's link to the overdue invoice
    # of an unpaid plan; 0 and None when plan_block is None.
    plan_block_at: float = 0
    pay_url: "str | None" = None
    disabled: bool = False
    # True when every model the session runs is outside the gated families, so
    # a spent per-model cap (Fable) does not stop this account serving it.
    gate_off: bool = False
    # Epoch seconds until which the provider refused this account with a 429
    # (`pi-pool limited`). 0 when no limit is on file.
    limited_until: float = 0
    # The model ids the provider lists for this account (codex `/models`, read with
    # its usage); None while no read listed them.
    models: "tuple | None" = None
    # Models the provider refused on this account under its current plan (`pi-pool refused`).
    refused_models: tuple = ()
    # The first of the tree's models this account cannot serve (with_models); None when it serves them all.
    unserved: "str | None" = None
    # What people see: the email, plus the organization when another pooled
    # account shares the email (one login can hold several organizations).
    label: str = ""

    def __post_init__(self):
        if not self.label:
            object.__setattr__(self, "label", self.email)


@dataclasses.dataclass(frozen=True)
class SessionKey:
    """Identity of the Prime Agent session tree that asked.

    One worker process serves one ROOT session and every rlm() subagent under
    it, so this is a session-TREE key and children inherit by construction.
    The short active id changes when a session is resumed in a new worker
    (verified 2026-09-06), so the uuid from the worker descriptor is the key
    and the short id is advisory.
    """
    key: str
    uuid: "str | None"
    active_id: "str | None"


def session_key():
    """The session tree that owns this process, or None outside one. On the machine that
    holds the accounts, `pi-pool serve` passes the asking machine's key in PI_POOL_SESSION_KEY."""
    forwarded = os.environ.get("PI_POOL_SESSION_KEY")
    if forwarded:
        given = json.loads(forwarded)
        return SessionKey(given["key"], given.get("uuid"), given.get("active"))
    active = os.environ.get(base.SESSION_ENV) or None
    uuid = None
    journal = os.environ.get(base.JOURNAL_ENV)
    if journal:
        worker_id = os.path.basename(journal).split(".", 1)[0]
        desc = base.load_json(os.path.join(os.path.dirname(journal), worker_id + ".json")) or {}
        uuid = desc.get("rootSessionId") or None
        # A worker that resumes a session asks before the daemon writes rootSessionId and sessionFile, and only the
        # starting descriptor's createCommand names the session file. On 10-22 and 10-23, 165 of 7,101 runs on us-metal02
        # asked under the short active id, so 76 trees each waited as a new tree that had lost its place, and 52 runs let go
        # of the turn queue with no account wait: 01a162a5 queued 21 min at 01:08Z and passed its claude19 cell.
        path = desc.get("sessionFile") or (desc.get("createCommand") or {}).get("sessionPath")
        if not uuid and path:
            # The file NAME is not the session id. A scratch session observed on
            # 2026-09-06 was 01a0759e-4100-... inside a file called
            # 01a0759e-3f5b-....jsonl, so read the id from the header line.
            try:
                with open(path) as f:
                    uuid = json.loads(f.readline()).get("id") or None
            except Exception:
                uuid = None
    key = uuid or active
    return SessionKey(key, uuid, active) if key else None


def resolve_session_arg(id_str, state):
    """--session <id>: a uuid, a short active id, or a uuid prefix, matched
    only against sessions already on file. No match is an error, not a
    silent new record."""
    if id_str in state["sessions"]:
        rec = state["sessions"][id_str]
        return SessionKey(id_str, rec.get("uuid"), rec.get("active_id"))
    hits = [k for k, rec in state["sessions"].items()
            if rec.get("active_id") == id_str or k.startswith(id_str)]
    if not hits:
        hits = [k for k, active in archived_active_ids().items() if active == id_str or k.startswith(id_str)]
    if len(hits) == 1:
        rec = state["sessions"][hits[0]]
        return SessionKey(hits[0], rec.get("uuid"), rec.get("active_id"))
    return None


def assert_codex_identity(token, expected_id):
    """A cheap boundary check against a stale parked file: fail closed
    rather than serve the wrong account's token."""
    got = (base.jwt_claims(token).get("https://api.openai.com/auth") or {}).get("chatgpt_account_id")
    if got != expected_id:
        raise RuntimeError(f"codex token identity mismatch: expected {expected_id}, got {got}")


# ---------------------------------------------------------- boundary parsers
def load_index(provider):
    """Parse one provider's index into Accounts. The only place the index's
    wire shape is understood. Raises when the file is unreadable, which the
    caller degrades on."""
    if provider == "anthropic":
        return _load_index_anthropic()
    if provider == "openai-codex":
        return _load_index_codex()
    raise ValueError(f"unknown provider {provider}")


def org_suffix(record):
    """The organization part of a label: its name, or "personal" for the
    organization Anthropic makes for every login ("<email>'s Organization")."""
    org = record.get("oauthAccount") or {}
    name = org.get("organizationName")
    email = record.get("email") or record.get("label")
    return "personal" if not name or name == f"{email}'s Organization" else name


def record_labels(records):
    """Display label per record id: the email, or `email (organization)` when
    more than one record has that email; the id prefix breaks a remaining tie."""
    emails = collections.Counter(r.get("email") or r["label"] for r in records)
    labels = {}
    for r in records:
        email = r.get("email") or r["label"]
        labels[r["id"]] = email if emails[email] == 1 else f"{email} ({org_suffix(r)})"
    shown = collections.Counter(labels.values())
    return {i: (f"{l} {i[:8]}" if shown[l] > 1 else l) for i, l in labels.items()}


def read_state(record):
    """The Account fields an index record's last usage read sets: the usage endpoint's retry time, when the last
    read failed and what the provider answered it. A read writes lastProbeAt each time and lastUsageAt only when it lands."""
    probe, landed = (record.get("lastProbeAt") or 0) / 1000, (record.get("lastUsageAt") or 0) / 1000
    failed = probe > landed
    return {"usage_retry_at": (record.get("usageRetryAt") or 0) / 1000, "read_failed_at": probe if failed else 0,
            "read_error": record.get("lastReadError") if failed else None}


def plan_state(record):
    """The Account fields of why Anthropic's profile says it refuses the account (base.plan_block): the reason, when
    the pool first read it, and the pay link of an unpaid plan."""
    plan = record.get("subscription")
    block = base.plan_block(plan)
    if block is None:
        return {}
    return {"plan_block": block, "plan_block_at": (plan.get("at") or 0) / 1000,
            "pay_url": plan.get("payUrl") if block == base.PLAN_UNPAID else None}


def next_read_at(a, now):
    """When a usage read can next land a figure for the account: now, unless the usage endpoint set a retry time or the
    last read failed. A failed read is tried again by `pi-pool sample` within SAMPLE_MAX_SEC, and by any hook that runs
    meanwhile (vending.reads_due); a read that lands wakes the trees it gives an earlier cell (vending.book_line)."""
    return max(now, a.usage_retry_at, a.read_failed_at + SAMPLE_MAX_SEC if a.read_failed_at else 0)


def _load_index_anthropic():
    records = base.read_index("anthropic")["accounts"]
    cfg, now = base.config(), time.time()
    labels = record_labels(records)
    out = []
    for a in records:
        five, seven = usage_pct(a, now)
        out.append(Account(
            provider="anthropic", id=a["id"], email=a.get("email") or a["label"], label=labels[a["id"]],
            needs_reauth=bool(a.get("needsReauth")), session_pct=five, weekly_pct=seven,
            gated_pct=gated_pct(a, cfg, now), cred=Keychain(base.claude_service(a["id"])),
            tier=a.get("tier") or "", windows=tuple(a.get("windows") or ()),
            usage_at=(a.get("lastUsageAt") or 0) / 1000, **read_state(a), **plan_state(a),
        ))
    return out


def _load_index_codex():
    now = time.time()
    out = []
    for a in base.read_index("openai-codex")["accounts"]:
        session_pct, weekly_pct = usage_pct(a, now)
        out.append(Account(
            provider="openai-codex", id=a["id"], email=a.get("email") or a["label"],
            needs_reauth=bool(a.get("needsReauth")), session_pct=session_pct,
            weekly_pct=weekly_pct, gated_pct=0, cred=CredFile(base.codex_secret(a["id"])),
            plan=(a.get("tier") or "").lower(), tier=a.get("tier") or "",
            windows=tuple(a.get("windows") or ()), usage_at=(a.get("lastUsageAt") or 0) / 1000, **read_state(a),
            models=tuple(a["models"]) if isinstance(a.get("models"), list) and a["models"] else None,
        ))
    return out


def find_account(accounts, selector):
    """The account an id, a label, an email or a unique id prefix names; None
    when none does. An email two accounts share names neither: that exits
    with the labels and ids to choose from."""
    for match in (lambda a: a.id == selector, lambda a: a.label == selector):
        hit = next((a for a in accounts if match(a)), None)
        if hit:
            return hit
    hits = [a for a in accounts if a.email == selector]
    if len(hits) > 1:
        raise SystemExit(f"{selector} names {len(hits)} accounts; pick one by label or id: "
                         + ", ".join(f"{a.label} ({a.id})" for a in hits))
    if hits:
        return hits[0]
    hits = [a for a in accounts if a.id.startswith(selector)]
    return hits[0] if len(hits) == 1 else None


# ---------------------------------------------------------------- state.json
def empty_provider_state():
    return {"pin": None, "cooldowns": {}, "disabled": {}, "limits": {}, "admissions": {}}


def with_pool_state(accounts, state, provider):
    """Apply what state.json knows about each account and the index does not: `pi-pool off`, the provider's own 429
    (`pi-pool limited`) and the models it refused on the account while the account kept the plan it had then
    (`pi-pool refused`)."""
    prov = state["providers"][provider]
    off = prov.get("disabled") or {}
    limits = prov.get("limits") or {}
    refusals = prov.get("model_refusals") or {}
    out = []
    for a in accounts:
        if a.id in off:
            a = dataclasses.replace(a, disabled=True)
        if a.id in limits:
            a = dataclasses.replace(a, limited_until=limits[a.id]["until"])
        refused = tuple(m for m, fact in (refusals.get(a.id) or {}).items() if fact.get("plan") == a.plan)
        if refused:
            a = dataclasses.replace(a, refused_models=refused)
        out.append(a)
    return out


def normalize(raw):
    """A v2 state with every provider. Pure and idempotent."""
    if raw.get("version") != 2:
        raw = {"version": 2, "providers": {}, "sessions": {}}
    for provider in base.PROVIDERS:
        raw.setdefault("providers", {}).setdefault(provider, empty_provider_state())
    raw.setdefault("sessions", {})
    return raw


def load_state():
    """Read state.json. Call under the pool flock."""
    now, ttl = time.time(), base.config()["pin_ttl_sec"]
    state = normalize(base.load_json(base.STATE, {}) or {})
    state["sessions"] = Sessions(state["sessions"], now, ttl)
    return state


# The session archive: one file per session record that has gone quiet. state.json holds only the records a
# full scan can count (in_use_counts, waits, admissions all look back at most active_session_sec), and every
# hook reads and writes all of state.json under the pool flock. On us-metal02 on 10-18 it held 7,718 records,
# 5,886 of them quiet for over a day, the 2.7 MB file cost about 80 ms a hold, and the flock was held 91% of
# the time. A record looked up by key comes back from the archive whole, so pins, models, moves and priority
# work as before. A pi-durable tree's key has a colon ("pi-durable:<uuid>"), which the pattern once refused, so on
# 11-26 2,015 quiet records, 1.3 MB of the 1.7 MB file, never left, a hold read and wrote 1.7 MB (about 110 ms),
# and hooks met a flock busy past STATE_LOCK_TIMEOUT 1,766 times in 7 days.
SAFE_KEY = re.compile(r"^[0-9A-Za-z][0-9A-Za-z._:-]{0,127}$")


def archive_dir():
    return os.path.join(base.POOL, "sessions-archive")


def last_active(rec):
    """When a session record last changed: its last request or its newest pin."""
    return max([rec.get("last_seen") or 0] + [(p or {}).get("at", 0) for p in (rec.get("pins") or {}).values()])


def archive_record(key, rec):
    """Write one record to the archive in one rename. False for a key that is no plain file name."""
    if not SAFE_KEY.match(key):
        return False
    folder = archive_dir()
    os.makedirs(folder, mode=0o700, exist_ok=True)
    path = os.path.join(folder, key + ".json")
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w") as f:
        f.write(json.dumps(rec, separators=(",", ":")))
    os.chmod(tmp, 0o600)
    stamp = last_active(rec)
    os.utime(tmp, (stamp, stamp))
    os.replace(tmp, path)
    return True


def archived_record(key, now, pin_ttl):
    """Read an archived record. Manual selections never expire."""
    if not isinstance(key, str) or not SAFE_KEY.match(key):
        return None
    rec = base.load_json(os.path.join(archive_dir(), key + ".json"))
    if not isinstance(rec, dict) or (not rec.get("pins") and now - last_active(rec) > pin_ttl):
        return None
    return normalize({"version": 2, "sessions": {key: rec}})["sessions"][key]


def sweep_archive(now, pin_ttl):
    """Delete expired automatic records and temporary files left by dead writers."""
    try:
        entries = list(os.scandir(archive_dir()))
    except FileNotFoundError:
        return
    for entry in entries:
        try:
            if ".tmp." in entry.name:
                if not pid_alive(entry.name.rsplit(".", 1)[-1]):
                    os.remove(entry.path)
            elif now - entry.stat().st_mtime > pin_ttl:
                rec = base.load_json(entry.path)
                if not isinstance(rec, dict) or not rec.get("pins"):
                    os.remove(entry.path)
        except FileNotFoundError:
            pass


def pid_alive(pid):
    try:
        os.kill(int(pid), 0)
    except (ValueError, ProcessLookupError):
        return False
    except PermissionError:
        pass
    return True


def archive_index_path():
    return os.path.join(base.POOL, "sessions-archive-index.json")


# A folder's mtime comes from the kernel's coarse clock, so a change within one tick of it can leave it as it was.
_CLOCK_TICK_NS = int(time.clock_getres(getattr(time, "CLOCK_REALTIME_COARSE", time.CLOCK_REALTIME)) * 1e9)


def archived_active_ids():
    """{key: active_id} for every archived record, from the index file beside the archive. The index keeps each
    file's inode, so a read loads only the files written since the last one, and none while the folder's mtime
    has not moved. On us-metal02 on 11-03 each --session lookup that missed state.json read all 5,768 archived
    records, about 300 ms, and `snapshot` makes three of them per thread, so the chat's accounts frame of a thread
    with no record took about 1 s."""
    folder = archive_dir()
    try:
        stat = os.stat(folder)
    except FileNotFoundError:
        return {}
    mtime = stat.st_mtime_ns
    saved = base.load_json(archive_index_path())
    files = saved.get("files") if isinstance(saved, dict) and saved.get("folder") == stat.st_ino and isinstance(saved.get("files"), dict) else None
    if files is not None and saved.get("mtime_ns") == mtime and saved.get("read_ns", 0) - mtime > 2 * _CLOCK_TICK_NS:
        return {key: entry[1] for key, entry in files.items()}
    read_ns = time.time_ns()
    try:
        names = [(entry.name[:-5], entry.inode()) for entry in os.scandir(folder) if entry.name.endswith(".json")]
    except FileNotFoundError:
        return {}
    files = files or {}
    kept = {}
    for key, inode in names:
        entry = files.get(key)
        if isinstance(entry, list) and len(entry) == 2 and entry[0] == inode:
            kept[key] = entry
            continue
        rec = base.load_json(os.path.join(folder, key + ".json"))
        if isinstance(rec, dict):
            kept[key] = [inode, rec.get("active_id")]
    tmp = f"{archive_index_path()}.tmp.{os.getpid()}"
    try:
        with open(tmp, "w") as f:
            f.write(json.dumps({"folder": stat.st_ino, "mtime_ns": mtime, "read_ns": read_ns, "files": kept}, separators=(",", ":")))
        os.chmod(tmp, 0o600)
        os.replace(tmp, archive_index_path())
    except OSError:
        pass
    return {key: entry[1] for key, entry in kept.items()}


def each_archived():
    """(key, record) for every archived record, for the rare command that must change them all (forget_account)."""
    try:
        names = sorted(os.listdir(archive_dir()))
    except FileNotFoundError:
        return
    for name in names:
        if name.endswith(".json"):
            rec = base.load_json(os.path.join(archive_dir(), name))
            if isinstance(rec, dict):
                yield name[:-5], rec


class Sessions(dict):
    """state["sessions"]: the records in state.json, and on a lookup by key (`in`, [], get, setdefault) the
    archived record under that key, which then joins state.json at the next save. Iterating sees state.json's
    records only."""

    def __init__(self, hot, now, pin_ttl):
        super().__init__(hot)
        self._now, self._ttl, self._absent = now, pin_ttl, set()

    def _promote(self, key):
        if key in self._absent:
            return None
        rec = archived_record(key, self._now, self._ttl)
        if rec is None:
            self._absent.add(key)
        else:
            dict.__setitem__(self, key, rec)
        return rec

    def __missing__(self, key):
        rec = self._promote(key)
        if rec is None:
            raise KeyError(key)
        return rec

    def __contains__(self, key):
        return dict.__contains__(self, key) or self._promote(key) is not None

    def get(self, key, default=None):
        return self[key] if key in self else default

    def setdefault(self, key, default=None):
        if key not in self:
            dict.__setitem__(self, key, default)
        return dict.__getitem__(self, key)
