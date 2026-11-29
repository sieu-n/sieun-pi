"""Usage reads: each account's windows from its provider, written into the account index.
`pi-pool refresh` reads the accounts it is asked for now; `pi-pool sample`, run every
minute by the pool host's timer, reads each account whose figure is due."""
import datetime, json, re, threading, time, urllib.error, urllib.parse, urllib.request

from . import base, registry, vending

CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
CODEX_MODELS_URL = "https://chatgpt.com/backend-api/codex/models"
CODEX_LIST_VERSION = "999.0.0"
READ_TIMEOUT = 10
FIVE_HOURS_SEC = 5 * 3600
WEEK_SEC = 7 * 24 * 3600
# An account is read again after SAMPLE_MIN_SEC when a window is nearly full, and
# after up to registry.SAMPLE_MAX_SEC as its headroom grows; a full window waits for its reset.
# Both are the cadence this pool's usage was sampled at from 2026-09-23 to 2026-10-18
# (26,807 good reads and 2,672 failed ones in the old sampler's log).
SAMPLE_MIN_SEC = 90
READERS = 4


PROVIDER_NAME = {"anthropic": "Anthropic", "openai-codex": "OpenAI"}


class TokenRejected(RuntimeError):
    """The usage endpoint answered 401: the provider no longer takes this access token."""


class RateLimited(Exception):
    def __init__(self, retry_at):
        super().__init__("rate limited")
        self.retry_at = retry_at


def instant_ms(value):
    """An ISO instant as epoch ms, else None."""
    if not isinstance(value, str):
        return None
    # Python 3.9's fromisoformat takes only 3 or 6 fraction digits and no "Z".
    text = re.sub(r"\.(\d+)", lambda m: "." + m.group(1)[:6].ljust(6, "0"), value.replace("Z", "+00:00"))
    try:
        return int(datetime.datetime.fromisoformat(text).timestamp() * 1000)
    except ValueError:
        return None


def error_message(raw):
    """The provider's own message in an error body, on one line, else None. Anthropic sends
    {"error": {"message"}}, and on 11-28 its probe answer for a seat whose organization turned
    OAuth off read "OAuth authentication is currently not allowed for this organization"."""
    try:
        body = json.loads(raw)
    except ValueError:
        return None
    err = body.get("error") if isinstance(body, dict) else None
    msg = err.get("message") if isinstance(err, dict) else err
    return re.sub(r"\s+", " ", msg).strip()[:160] or None if isinstance(msg, str) else None


def get_json(url, headers):
    """The JSON body of one GET. A failure raises with the provider's status code and its
    own message, which the Accounts page shows as the row's last read."""
    name = "Anthropic" if "anthropic.com" in url else "OpenAI"
    req = urllib.request.Request(url, headers={"Content-Type": "application/json", **headers})
    try:
        with urllib.request.urlopen(req, timeout=READ_TIMEOUT) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        if e.code == 429:
            after = (e.headers.get("Retry-After") or "").strip()
            raise RateLimited(time.time() + int(after) if after.isdigit() and int(after) > 0 else None) from None
        if e.code == 401:
            raise TokenRejected(f"signed out: {name} refused the token (401)") from None
        try:
            msg = error_message(e.read())
        except OSError:
            msg = None
        raise RuntimeError(f"{name} answered {e.code}" + (f": {msg}" if msg else "")) from None
    except (OSError, ValueError) as e:
        raise RuntimeError(f"{name} did not answer ({type(e).__name__})") from None


class PlanRefused(Exception):
    """Anthropic's profile names why it refuses the account (base.plan_block), so its usage is not read."""
    def __init__(self, block):
        super().__init__(block)
        self.block = block


PLAN_REASON = {base.PLAN_UNPAID: "Anthropic refuses this account while its invoice is unpaid",
               base.PLAN_CANCELED: "Anthropic refuses this account because its plan was canceled",
               base.PLAN_NO_SEAT: "Anthropic refuses this account because it has no seat in its Team"}


def read_subscription(token):
    """What Anthropic's profile says about the account's plan (base.plan_from), or None when the read fails or
    its body has another shape. The profile answers 200 for an account whose organization is refused and names
    the reason (base.plan_block), where the usage read answers only a 403 or the edge's 429."""
    try:
        return base.plan_from(get_json(base.PROFILE_URL, {"Authorization": f"Bearer {token}", "User-Agent": base.USER_AGENT}))
    except Exception:
        return None


def claude_windows(body, at_ms):
    """Windows from Claude's usage body: the 5h window and the week, each when the body
    has one, and each per-model weekly limit. A team seat's body has no week, and on
    2026-11-08 the max 20x accounts krenerd77 and claude12 answered five_hour null with a
    week at 5% and 3% while /v1/messages served them (7d the only claim in its headers).
    A body with neither is a failed read."""
    rows = [("five_hour", FIVE_HOURS_SEC), ("seven_day", WEEK_SEC)]
    out = [{"name": None, "usedPercentage": body[key]["utilization"], "resetsAt": instant_ms(body[key].get("resets_at")),
            "windowSeconds": secs, "sampledAt": at_ms}
           for key, secs in rows if isinstance(body, dict) and isinstance(body.get(key), dict)
           and isinstance(body[key].get("utilization"), (int, float))]
    if not out:
        raise RuntimeError("usage read returned no 5h or weekly window")
    for row in body.get("limits") or []:
        model = ((row.get("scope") or {}).get("model") or {}).get("display_name") if isinstance(row, dict) else None
        if row.get("kind") == "weekly_scoped" and isinstance(row.get("percent"), (int, float)) and isinstance(model, str):
            out.append({"name": model, "usedPercentage": row["percent"], "resetsAt": instant_ms(row.get("resets_at")),
                        "windowSeconds": WEEK_SEC, "sampledAt": at_ms})
    return out


def codex_windows(body, at_ms):
    """Windows from the ChatGPT usage body: the primary and secondary windows of the
    plan, then those of each additional limit under its name."""
    if not isinstance(body, dict):
        raise RuntimeError("usage read returned no body")

    def rows(limit, name):
        for w in ((limit or {}).get("primary_window"), (limit or {}).get("secondary_window")):
            if isinstance(w, dict) and isinstance(w.get("used_percent"), (int, float)):
                yield {"name": name, "usedPercentage": w["used_percent"],
                       "resetsAt": w["reset_at"] * 1000 if isinstance(w.get("reset_at"), (int, float)) else None,
                       "windowSeconds": w.get("limit_window_seconds"), "sampledAt": at_ms}
    out = list(rows(body.get("rate_limit"), None))
    for extra in body.get("additional_rate_limits") or []:
        if isinstance(extra, dict) and isinstance(extra.get("limit_name"), str):
            out += rows(extra.get("rate_limit"), extra["limit_name"])
    return out


def merge_named(fresh, old):
    """Keep the old per-model rows when a read brings none newer: Claude leaves a
    model limit out of a body now and then."""
    named = lambda ws: [w for w in ws if w.get("name") is not None]
    newest = lambda ws: max([0] + [w.get("sampledAt") or 0 for w in ws])
    keep = named(fresh) if named(fresh) and newest(named(old)) <= newest(named(fresh)) else named(old)
    return [w for w in fresh if w.get("name") is None] + keep


def tier_label(creds):
    """'max 20x', 'team', 'pro' from a Claude credential's subscription and rate tier."""
    sub = creds.get("subscriptionType")
    multiplier = next((seg for seg in (creds.get("rateLimitTier") or "").split("_")
                       if len(seg) > 1 and seg.endswith("x") and seg[:-1].isdigit()), None)
    if sub is None:
        return multiplier
    return f"{sub} {multiplier}" if multiplier else sub


def fetch_usage(provider, account, token, started, resets=False):
    """(windows, extra index fields, body) from one usage read with `token`. With `resets`, a Claude read also
    asks for the account's banked resets in the same request (limit_resets.usage_request): Anthropic's edge
    answers a second request to the usage path within seconds with a 429, so the read and the reset check
    cannot be two requests (11-29: the reset check after each of the owner's 10 refresh clicks on the healthy
    claude-virev1 failed, and 6 of his 8 reads did)."""
    if provider == "anthropic":
        if resets:
            from . import limit_resets
            params, client = limit_resets.usage_request()
        else:
            params, client = {}, {}
        body = get_json(CLAUDE_USAGE_URL + "?" + urllib.parse.urlencode({"at_wall": 1, "skip_spend": 1, **params}),
                        {"Authorization": f"Bearer {token}", "anthropic-beta": "oauth-2025-04-20", **client})
        tier = tier_label(base.KeychainAdapter(account.cred.service).read() or {})
        return claude_windows(body, started), {"tier": tier} if tier else {}, body
    headers = {"Authorization": f"Bearer {token}", "User-Agent": "codex-cli", "ChatGPT-Account-Id": account.id}
    body = get_json(CODEX_USAGE_URL, headers)
    extra = {k: body[v] for k, v in (("email", "email"), ("tier", "plan_type")) if isinstance(body.get(v), str)}
    models = codex_models(headers)
    if models:
        extra["models"] = models
    return codex_windows(body, started), extra, body


def codex_models(headers):
    """The model ids Codex serves this account, or None when the list cannot be read. The list hides each model
    whose minimal_client_version is above client_version, so CODEX_LIST_VERSION asks for every one: on 10-28
    client_version 0.130.0 listed 1 model for the free account ungsugoe5 and 0.200.0 and up listed 5. A failed
    list read keeps the account's last list."""
    try:
        body = get_json(CODEX_MODELS_URL + "?" + urllib.parse.urlencode({"client_version": CODEX_LIST_VERSION}), headers)
    except Exception:
        return None
    slugs = [m.get("slug") for m in (body.get("models") if isinstance(body, dict) else None) or [] if isinstance(m, dict)]
    return [s for s in slugs if isinstance(s, str)] or None


def read_account(provider, account, cfg, manual=False):
    """Read one account's usage and save it in the index. Returns
    {"ok": True, "usage_at"} or {"ok": False, "reason", "retry_at"}. A `manual` read, which a person asked for,
    sends the request even while a rate limit the endpoint set earlier runs (owner, #sw-factory-build p249, 11-28:
    "don't reject this manual refreshes"), logs one `usage_manual_read` line with the time it was sent, and saves
    the Claude account's banked resets from the same answer."""
    now = time.time()
    record = next((r for r in base.read_index(provider)["accounts"] if r["id"] == account.id), None)
    if record is None:
        return {"ok": False, "reason": "the account left the pool", "retry_at": None}
    retry_at = (record.get("usageRetryAt") or 0) / 1000
    if retry_at > now and not manual:
        return {"ok": False, "reason": f"the usage endpoint rate limited this account, next read in "
                                       f"{max(1, round((retry_at - now) / 60))}m", "retry_at": round(retry_at)}
    started = int(now * 1000)
    change, outcome, body, token, asked = None, None, None, None, {}

    def failed(reason, until=None, signed_out=False):
        """The index change of a read that failed. A Claude read that reached Anthropic with a token it took also
        asks the profile what the plan is, so the row can say why the account is refused (read_subscription)."""
        subscription = (asked["plan"] if "plan" in asked else
                        read_subscription(token) if provider == "anthropic" and token and not signed_out else None)

        def change(rec):
            rec["lastProbeAt"] = started
            rec["lastReadError"] = reason
            if until:
                rec["usageRetryAt"] = int(until * 1000)
            if subscription:
                base.keep_plan(rec, subscription, started)
            return True
        return change

    try:
        token, _ = vending.credential_for(account, cfg)
        if manual and provider == "anthropic" and base.plan_block(record.get("subscription")):
            # A click on an account whose profile named why Anthropic refuses it asks the profile again, which
            # answers 200, and reads usage only once the profile names no reason. Its usage read answers 403,
            # and the third 403 on one token makes the edge answer that token's usage reads 429 for an hour
            # (11-29 18:54: two clicks on claude-virev10 got the 403 and the third got 429 until 19:54).
            asked["plan"] = read_subscription(token)
            if base.plan_block(asked["plan"]):
                raise PlanRefused(base.plan_block(asked["plan"]))
        try:
            windows, extra, body = fetch_usage(provider, account, token, started, resets=manual)
        except TokenRejected:
            # A revoked grant leaves an access token that still looks live (fhnyq29tw5, 10-22: 58 h left,
            # 401 on every read). Refreshing it either marks a dead grant needsReauth or reads again.
            token, _ = vending.credential_for(account, cfg, rejected=token)
            windows, extra, body = fetch_usage(provider, account, token, started, resets=manual)

        def change(rec):
            rec["lastProbeAt"] = started
            if (rec.get("lastUsageAt") or 0) >= started:
                return True
            rec["windows"] = merge_named(windows, rec.get("windows") or []) if provider == "anthropic" else windows
            rec["lastUsageAt"] = started
            rec.pop("usageRetryAt", None)
            rec.pop("lastReadError", None)
            rec.pop("subscription", None)
            rec.update(extra)
            return True
        outcome = {"ok": True, "usage_at": round(started / 1000)}
    except RateLimited as e:
        until = e.retry_at
        reason = f"{PROVIDER_NAME[provider]} rate limited usage reads (429)"
        landed = (record.get("lastUsageAt") or 0) / 1000
        if manual and not until and landed and landed >= (record.get("lastProbeAt") or 0) / 1000:
            # A 429 with no wait is the edge's answer to a read that follows another too closely (11-29:
            # claude-virev1 read 200 at 16:39:03 and 429 with Retry-After 0 at 16:39:30; claude20, which the
            # sampler reads every 90 s at 99% of its week, answered it 23 s and 51 s after a sampler read and
            # 4 times more in the next 8 s). The account's last read landed, so a click's answer is that read:
            # its numbers stand, and usage_at says how old they are. The sampler's own read keeps its failure.
            age = now - landed
            outcome = {"ok": True, "usage_at": round(landed), "reason": f"{PROVIDER_NAME[provider]} rate limited this read (429); "
                       f"the read from {f'{max(1, round(age))} s' if age < 90 else registry.fmt_dur(age)} ago stands"}
            body = None
        else:
            change = failed(reason, until)
            outcome = {"ok": False, "reason": reason, "retry_at": round(until) if until else None}
    except PlanRefused as e:
        change = failed(PLAN_REASON[e.block])
        outcome = {"ok": False, "reason": PLAN_REASON[e.block], "retry_at": None, "plan_block": e.block}
    except Exception as e:
        # A dead grant is a sign-out: base.GrantDead names the token endpoint's code first ("invalid_grant: ...").
        reason = (f"signed out: {PROVIDER_NAME[provider]} refused the sign-in ({str(e).split(':')[0]})"
                  if isinstance(e, base.GrantDead) else str(e)[:200])
        change = failed(reason, signed_out=isinstance(e, (base.GrantDead, TokenRejected)))
        outcome = {"ok": False, "reason": reason, "retry_at": None}
    if manual:
        base.log("usage_manual_read", provider=provider, account=account.label, sent_at=round(started / 1000, 1),
                 ok=outcome["ok"], reason=outcome.get("reason"), retry_at=outcome.get("retry_at"))
    if change is not None:
        with base.index_lock(provider):
            if not base.update_account(provider, account.id, change):
                return {"ok": False, "reason": "the account left the pool during the read", "retry_at": None}
    if manual and provider == "anthropic" and outcome["ok"] and body is not None:
        from . import limit_resets
        limit_resets.save_from_usage(account.id, round(started / 1000), body)
    return outcome


def read_many(selection, emit, timeout=registry.REFRESH_TIMEOUT_SEC, manual=False):
    """Read the accounts of `selection` ({provider: ids or None for all}), READERS at a
    time, and pass each event to `emit`: accounts, reading, read, error. An account
    still unread at the deadline is reported as not finished. Returns the providers
    that failed as a whole."""
    cfg, errors, jobs, lock = base.config(), {}, [], threading.Lock()
    for provider, ids in selection.items():
        try:
            accounts = registry.load_index(provider)
        except Exception as e:
            errors[provider] = str(e)[:300]
            emit({"event": "error", "provider": provider, "message": errors[provider]})
            continue
        chosen = [next((a for a in accounts if a.id == i), i) for i in ids] if ids else accounts
        emit({"event": "accounts", "provider": provider, "accounts": [
            {"id": a, "email": None, "label": a} if isinstance(a, str) else {"id": a.id, "email": a.email, "label": a.label}
            for a in chosen]})
        jobs += [(provider, a) for a in chosen]
    pending = list(jobs)

    def say(event):
        with lock:
            emit(event)

    def worker():
        while True:
            with lock:
                if not jobs:
                    return
                provider, a = jobs.pop(0)
            if isinstance(a, str):
                say({"event": "read", "provider": provider, "id": a, "email": None, "label": a,
                     "ok": False, "reason": "not in the pool", "retry_at": None})
                pending.remove((provider, a))
                continue
            say({"event": "reading", "provider": provider, "id": a.id, "email": a.email, "label": a.label})
            try:
                result = read_account(provider, a, cfg, manual)
            except Exception as e:
                result = {"ok": False, "reason": str(e)[:200], "retry_at": None}
            with lock:
                if (provider, a) in pending:
                    pending.remove((provider, a))
                    emit({"event": "read", "provider": provider, "id": a.id, "email": a.email, "label": a.label, **result})
    threads = [threading.Thread(target=worker, daemon=True) for _ in range(min(READERS, len(jobs)))]
    for t in threads:
        t.start()
    deadline = time.monotonic() + timeout
    for t in threads:
        t.join(max(0.0, deadline - time.monotonic()))
    with lock:
        for provider, a in list(pending):
            emit({"event": "read", "provider": provider, "id": a.id, "email": a.email, "label": a.label,
                  "ok": False, "reason": f"the read did not finish in {timeout}s", "retry_at": None})
        pending.clear()
        jobs.clear()
    return errors


def sample_interval(record, cfg, now):
    """Seconds between two reads of one account: registry.SAMPLE_MAX_SEC scaled by the
    headroom of its fullest window (unnamed, and the gated model caps), never under
    SAMPLE_MIN_SEC; registry.SAMPLE_MAX_SEC once a window is full."""
    families = [f.lower() for f in cfg["switch_models"]]
    windows = [w for w in record.get("windows") or []
               if w.get("name") is None or any(f in registry.family_tokens(w["name"]) for f in families)]
    if not any(w.get("name") is None for w in windows):
        return SAMPLE_MIN_SEC
    used = max(registry.live_pct(w, now) for w in windows)
    if used >= 100:
        return registry.SAMPLE_MAX_SEC
    return max(SAMPLE_MIN_SEC, registry.SAMPLE_MAX_SEC * (1 - used / 100))


def due(provider, cfg, now):
    """The accounts whose figure is older than their sample interval."""
    out = []
    records = {r["id"]: r for r in base.read_index(provider)["accounts"]}
    for a in registry.load_index(provider):
        rec = records.get(a.id) or {}
        last = max(rec.get("lastUsageAt") or 0, rec.get("lastProbeAt") or 0) / 1000
        if not a.needs_reauth and now - last > sample_interval(rec, cfg, now):
            out.append(a.id)
    return out


def refused_by_org(ids, now):
    """The accounts of `ids` that the last /v1/messages probe found refused for their organization ("oauth not
    allowed for organization": a paused, unpaid or removed seat). Their usage read gets a 403 a few times and then
    only 429s with Retry-After 3600, and each read after the hour starts a new hour. From 11-15 to 11-28 eleven
    such accounts were read about once an hour each for 6 to 13 days, and every answer was a 429. The sampler
    probes them instead, and reads one the first minute after the probe accepts it again."""
    prov = registry.load_state()["providers"]["anthropic"]
    reasons, cooldowns = prov.get("cooldown_reasons") or {}, prov.get("cooldowns") or {}
    return {i for i in ids if reasons.get(i) == base.OAUTH_OFF and (cooldowns.get(i) or 0) > now}


def cmd_sample(rest=()):
    """`pi-pool sample`: read every account whose usage figure is due. The pool
    host's timer runs it every minute."""
    cfg, now = base.config(), time.time()
    selection = {}
    for provider in base.PROVIDERS:
        try:
            ids = due(provider, cfg, now)
        except Exception as e:
            base.log("sample_failed", provider=provider, error=str(e)[:200])
            continue
        if ids:
            selection[provider] = ids
    refused = refused_by_org(selection.get("anthropic") or (), now)
    selection = {p: [i for i in ids if i not in refused] for p, ids in selection.items()}
    selection = {p: ids for p, ids in selection.items() if ids}
    if not selection and not refused:
        return 0
    failed, read = [], {}

    def note(e):
        if e.get("event") == "read" and not e.get("ok"):
            failed.append(e.get("label"))
        elif e.get("event") == "read":
            read.setdefault(e["provider"], []).append(e["id"])
    if selection:
        read_many(selection, note)
    base.log("usage_sample", accounts=sum(len(v) for v in selection.values()), failed=failed, refused=len(refused))
    for provider, ids in read.items():
        vending.book_opened(provider, ids)
    failed_claude = set(selection.get("anthropic") or ()) & {a.id for a in registry.load_index("anthropic") if a.label in failed}
    if failed_claude | refused:
        vending.probe_failed_reads(failed_claude | refused)
    return 0
