"""The token hook: state writers, credentials, the fallback login and adopt-logins, the
refusal probe, and vend()."""
import dataclasses, json, os, subprocess, sys, time

from . import base, limited, registry, sched


class HookWriter:
    """The hook's mutation surface on state.json: vends, admissions, waits,
    cooldowns and limits. It never writes a pin. `pi-pool limited` and `refused`
    write through it too, because they record what the provider answered."""

    def __init__(self, state):
        self._state = state

    def _rec(self, key, now):
        rec = self._state["sessions"].setdefault(key.key, {})
        rec.setdefault("uuid", key.uuid)
        rec.setdefault("active_id", key.active_id)
        rec.setdefault("pins", {})
        rec.setdefault("last_seen", now)
        return rec

    def record_vend(self, key, provider, account, source, reason, shadowed, now, parent, moved=False):
        """`parent` is (pid, start) of the calling process, read before the flock.
        A vend ends the tree's wait; `moved` adds one move to its 24 h budget."""
        rec = self._rec(key, now)
        rec["uuid"], rec["active_id"] = key.uuid, key.active_id
        rec["pid"], rec["pid_start"] = parent
        rec["last_seen"] = now
        prev = (rec.setdefault("vends", {})).get(provider) or {}
        same = prev.get("account_id") == account.id
        rec["vends"][provider] = {
            "account_id": account.id, "email": account.label, "source": source,
            "reason": reason, "shadowed": list(shadowed) if shadowed else None,
            "at": now, "n": (prev.get("n", 0) + 1) if same else 1,
            # since when the tree has been on this account: a 429 from a request sent
            # before it belongs to the account the tree had then (cmd_limited --since)
            "from": prev.get("from", prev.get("at", now)) if same else now,
        }
        (rec.get("wait") or {}).pop(provider, None)
        if moved:
            rec.setdefault("moves", {}).setdefault(provider, []).append(now)
        return rec["vends"][provider]

    def admit(self, key, provider, account_id, now):
        """R4: one tree entered `account_id` now; its cell is taken."""
        entries = self._state["providers"][provider].setdefault("admissions", {}).setdefault(account_id, [])
        entries.append([now, key.key if key else None])

    def set_wait(self, key, provider, account_id, slot_at, now):
        """R5: the tree waits for its slot on `account_id`. Its wait start stays the
        first one, so a tree keeps its place in the queue."""
        rec = self._rec(key, now)
        waits = rec.setdefault("wait", {})
        since = (waits.get(provider) or {}).get("since", now)
        waits[provider] = {"account": account_id, "slot_at": slot_at, "since": since}

    def set_cooldown(self, provider, account_id, until, reason=None):
        prov = self._state["providers"][provider]
        prov["cooldowns"][account_id] = until
        if reason:
            prov.setdefault("cooldown_reasons", {})[account_id] = reason

    def refuse_model(self, provider, account, model, now):
        """The provider refused `model` on `account`. The fact holds while the account keeps the plan it has now."""
        facts = self._state["providers"][provider].setdefault("model_refusals", {}).setdefault(account.id, {})
        facts[model] = {"at": now, "plan": account.plan}

    def start_reads(self, provider, ids, now):
        """A background usage read of these accounts starts now."""
        reads = self._state["providers"][provider].setdefault("usage_reads", {})
        reads.update({account_id: now for account_id in ids})

    def set_limit(self, provider, account_id, until, key, now):
        """The provider answered 429 for this account until `until`. Several
        sessions can report one limit; the latest reset wins."""
        limits = self._state["providers"][provider].setdefault("limits", {})
        prev = limits.get(account_id) or {}
        limits[account_id] = {"until": max(until, prev.get("until", 0)), "at": now,
                              "session": key.key if key else None}

    def prune(self, cfg, now):
        """Drop expired cooldowns and limits, admissions older than
        ADMISSION_KEEP_SEC, moves older than a day, the cell of a wait whose slot
        passed WAIT_STALE_SEC ago (its place stays until PLACE_KEEP_SEC after the
        slot), and automatic sessions inactive for pin_ttl_sec.
        Moves a record quiet for active_session_sec with no wait to the session
        archive (registry.Sessions). Returns whether anything changed, so a request that prunes nothing does
        not rewrite the file. Liveness is NOT a pid test: a session resumed in a
        new worker keeps its pin, which is the whole point of keying by uuid."""
        dropped = 0
        for provider in base.PROVIDERS:
            prov = self._state["providers"][provider]
            cd = prov["cooldowns"]
            reasons = prov.get("cooldown_reasons") or {}
            for account_id in [u for u, t in cd.items() if t <= now]:
                del cd[account_id]
                dropped += 1
            for account_id in [u for u in reasons if u not in cd]:
                del reasons[account_id]
                dropped += 1
            limits = prov.get("limits") or {}
            for account_id in [u for u, rec in limits.items() if rec["until"] <= now]:
                del limits[account_id]
                dropped += 1
            reads = prov.get("usage_reads") or {}
            for account_id in [u for u, at in reads.items() if now - at > registry.REFRESH_TIMEOUT_SEC]:
                del reads[account_id]
                dropped += 1
            admissions = prov.get("admissions") or {}
            for account_id, entries in list(admissions.items()):
                kept = [e for e in entries if now - e[0] <= sched.ADMISSION_KEEP_SEC]
                if len(kept) != len(entries):
                    dropped += 1
                    if kept:
                        admissions[account_id] = kept
                    else:
                        del admissions[account_id]
        ttl, quiet = cfg["pin_ttl_sec"], cfg["active_session_sec"]
        archived = 0
        for key in list(self._state["sessions"]):
            rec = self._state["sessions"][key]
            last = registry.last_active(rec)
            if now - last > ttl and not rec.get("pins"):
                del self._state["sessions"][key]
                dropped += 1
                continue
            waits = rec.get("wait") or {}
            for provider, w in list(waits.items()):
                if not w.get("account") and w["slot_at"] < now - sched.PLACE_KEEP_SEC:
                    del waits[provider]
                    dropped += 1
                elif w.get("account") and w["slot_at"] < now - sched.WAIT_STALE_SEC:
                    waits[provider] = {"slot_at": w["slot_at"], "since": w["since"]}
                    dropped += 1
            moves = rec.get("moves") or {}
            for provider, times in list(moves.items()):
                kept = [t for t in times if now - t < sched.MOVE_WINDOW_SEC]
                if len(kept) != len(times):
                    dropped += 1
                    if kept:
                        moves[provider] = kept
                    else:
                        del moves[provider]
            if now - last > quiet and not rec.get("wait") and registry.archive_record(key, rec):
                del self._state["sessions"][key]
                archived += 1
        if archived:
            registry.sweep_archive(now, ttl)
        return dropped + archived > 0


class IntentWriter:
    """`pi-pool use` / `pin` / `unpin` / `switch` / `priority`. It never writes a vend."""

    def __init__(self, state):
        self._state = state

    def _rec(self, key, now):
        rec = self._state["sessions"].setdefault(key.key, {})
        rec["uuid"], rec["active_id"] = key.uuid, key.active_id
        rec.setdefault("vends", {})
        rec.setdefault("last_seen", now)
        return rec

    def set_pin(self, key, provider, account_id, by, now):
        self._rec(key, now).setdefault("pins", {})[provider] = {"account_id": account_id, "at": now, "by": by}

    def set_priority(self, key, priority, now, labeled=False):
        """R7: the tree's class. A tree with no record yet (a thread made a moment
        ago) gets one, so its first request already counts as this class. `labeled`:
        the class is the owner's sidebar label, which `snapshot --tree` reports."""
        rec = self._rec(key, now)
        rec["priority"] = priority
        if labeled:
            rec["priority_label"] = priority
        else:
            rec.pop("priority_label", None)


    def clear_pin(self, key, provider):
        rec = self._state["sessions"].get(key.key)
        if rec:
            (rec.get("pins") or {}).pop(provider, None)
            if os.path.isfile(os.path.join(registry.archive_dir(), key.key + ".json")):
                registry.archive_record(key.key, rec)

    def set_pool_pin(self, provider, account_id):
        self._state["providers"][provider]["pin"] = account_id

    def clear_pool_pin(self, provider):
        self._state["providers"][provider]["pin"] = None

    def leave(self, key, provider, account_id, now):
        """`pi-pool switch`: the session's next request moves off `account_id`.
        Inert once the session is on another account, so nothing clears it."""
        rec = self._state["sessions"].setdefault(key.key, {})
        rec["uuid"], rec["active_id"] = key.uuid, key.active_id
        rec.setdefault("vends", {})
        rec.setdefault("last_seen", now)
        rec.setdefault("leave", {})[provider] = {"account_id": account_id, "at": now}

    def set_disabled(self, provider, account_id, off, now):
        disabled = self._state["providers"][provider].setdefault("disabled", {})
        if off:
            disabled.setdefault(account_id, now)
        else:
            disabled.pop(account_id, None)

    def forget_account(self, provider, account_id):
        """Drop account health and waits, but keep explicit account selections."""
        prov = self._state["providers"][provider]
        for key in ("disabled", "cooldowns", "cooldown_reasons", "limits", "admissions", "model_refusals"):
            (prov.get(key) or {}).pop(account_id, None)
        for rec in self._state["sessions"].values():
            waits = rec.get("wait") or {}
            if (waits.get(provider) or {}).get("account") == account_id:
                del waits[provider]


# ----------------------------------------------------------------- credentials
def credential_for_keychain(a, cfg, refresh=True, rejected=None):
    """(access_token, source) from the account's Keychain item. A refresh takes
    the index flock, then re-reads before rotating. With refresh=False, None
    instead of a refresh. `rejected` is an access token the provider answered 401
    to: it is refreshed whatever its expiry says."""
    service = a.cred.service
    adapter = base.KeychainAdapter(service)
    creds = adapter.read()
    if not creds:
        raise RuntimeError(f"no credential in {a.label}'s store; run `pi-pool login {a.id}`")
    if not creds.get("accessToken") or not creds.get("refreshToken"):
        raise RuntimeError(f"{a.label}'s store was cleared after a failed refresh (needs reauth)")
    remaining = (creds["expiresAt"] - time.time() * 1000) / 1000
    if remaining > cfg["refresh_skew_sec"] and creds["accessToken"] != rejected:
        return creds["accessToken"], "store"
    if not refresh:
        return None

    with base.index_lock("anthropic"):
        creds2 = base.recover_rotation(service, adapter)
        if (creds2["expiresAt"] - time.time() * 1000) / 1000 > cfg["refresh_skew_sec"] \
                and creds2["accessToken"] != rejected:
            return creds2["accessToken"], "store"
        try:
            merged = base.refresh_token(creds2)
        except base.GrantDead:
            base.mark_needs_reauth("anthropic", a.id)
            raise
        # A refresh rotates the grant server-side the instant it returns: journal
        # it BEFORE the keychain write, or a crash in between strands the account
        # on a superseded refresh token.
        base.journal_write(service, merged)
        adapter.write(merged)
        base.journal_clear(service)
        base.log("refreshed", account=a.label, provider="anthropic",
                 expires_in_h=round((merged["expiresAt"] - time.time() * 1000) / 3600000, 2))
        return merged["accessToken"], "refreshed"


def credential_for_codex(a, cfg, refresh=True, rejected=None):
    """(access_token, source) from the account's auth.json; with refresh=False, None instead of a refresh.
    `rejected` is an access token the provider answered 401 to: it is refreshed whatever its exp says."""
    adapter = base.CodexFileAdapter(a.cred.path)
    store_key = "codex-" + a.id
    blob = adapter.read()
    if not blob or not (blob.get("tokens") or {}).get("access_token"):
        raise RuntimeError(f"no credential in {a.label}'s codex store; run `pi-pool login {a.id} --provider openai-codex`")
    token = blob["tokens"]["access_token"]
    if base.jwt_claims(token)["exp"] - time.time() > cfg["refresh_skew_sec"] and token != rejected:
        registry.assert_codex_identity(token, a.id)
        return token, "store"
    if not refresh:
        return None

    with base.index_lock("openai-codex"):
        blob = base.recover_rotation(store_key, adapter)
        token = blob["tokens"]["access_token"]
        if base.jwt_claims(token)["exp"] - time.time() > cfg["refresh_skew_sec"] and token != rejected:
            registry.assert_codex_identity(token, a.id)
            return token, "store"
        try:
            fresh = base.refresh_codex_token(blob["tokens"]["refresh_token"])
        except base.GrantDead:
            base.mark_needs_reauth("openai-codex", a.id)
            raise
        merged = base.merge_codex_tokens(blob, fresh)
        base.journal_write(store_key, merged)
        adapter.write(merged)
        base.journal_clear(store_key)
        token = merged["tokens"]["access_token"]
        registry.assert_codex_identity(token, a.id)
        base.log("refreshed", account=a.label, provider="openai-codex",
                 expires_in_h=round((base.jwt_claims(token)["exp"] - time.time()) / 3600, 2))
        return token, "refreshed"


def credential_for(a, cfg, refresh=True, rejected=None):
    if isinstance(a.cred, registry.Keychain):
        return credential_for_keychain(a, cfg, refresh, rejected)
    if isinstance(a.cred, registry.CredFile):
        return credential_for_codex(a, cfg, refresh, rejected)
    raise RuntimeError(f"unknown credential kind for {a.id}")


def stay_now(state, d, tree, key, provider, cfg, now, parent):
    """The token of a tree that stays on its account, with the vend recorded in `state`, so the hook takes the
    pool flock once instead of twice. Only for a stay whose credential is a file read with no refresh: a Keychain
    read runs security(1), which the flock must not wait on. None sends the vend down the two-flock path.
    On us-metal02 on 10-18 the flock was held 91% of the time, each hold read and wrote the 2.7 MB state.json,
    and 23 hooks in 10 min gave up after STATE_LOCK_TIMEOUT."""
    if key is None or not isinstance(d, (sched.Stay, sched.Admit)) or d.account.id != tree.current:
        return None
    if isinstance(d.account.cred, registry.Keychain) and not base.FILE_SECRETS:
        return None
    try:
        got = credential_for(d.account, cfg, refresh=False)
    except Exception:
        return None
    if got is None:
        return None
    HookWriter(state).record_vend(key, provider, d.account, got[1], d.reason, d.shadowed, now, parent)
    return got[0]


def agent_dir():
    return os.environ.get("PRIME_AGENT_CODING_AGENT_DIR") or os.path.join(base.HOME, ".prime", "agent")


def load_fallback():
    return base.load_json(base.FALLBACK) or {}


def fallback_token(provider, cfg):
    """The user's own OAuth login for `provider`, adopted out of Prime's
    auth.json (see adopt-logins). Used only when no pooled account can serve.
    It is an independent grant family, so refreshing it never touches a store."""
    with base.Flock(os.path.join(base.POOL, "fallback.lock"), timeout=base.INDEX_LOCK_TIMEOUT):
        fb = load_fallback()
        creds = fb.get(provider)
        if not creds or creds.get("type") != "oauth":
            return None
        if (creds["expires"] - time.time() * 1000) / 1000 > cfg["refresh_skew_sec"]:
            return creds["access"]
        if provider == "anthropic":
            fresh = base.refresh_token({"refreshToken": creds["refresh"], "scopes": creds.get("scopes")})
            creds = dict(creds, access=fresh["accessToken"], refresh=fresh["refreshToken"],
                         expires=fresh["expiresAt"])
        else:
            fresh = base.refresh_codex_token(creds["refresh"])
            creds = dict(creds, access=fresh["access_token"],
                         refresh=fresh.get("refresh_token") or creds["refresh"],
                         expires=base.jwt_claims(fresh["access_token"])["exp"] * 1000)
        fb[provider] = creds
        base.save_json(base.FALLBACK, fb)
        base.log("fallback_refreshed", provider=provider)
        return creds["access"]


class AuthJsonLock:
    """Prime's own lock on auth.json: proper-lockfile's `<file>.lock` directory,
    stale after 30s, the lock AuthStorage.withLockAsync takes before a write."""

    STALE_SEC = 30.0

    def __init__(self, path, timeout=5.0):
        self.dir, self.timeout = path + ".lock", timeout

    def __enter__(self):
        deadline = time.time() + self.timeout
        while True:
            try:
                os.mkdir(self.dir)
                return self
            except FileExistsError:
                try:
                    if time.time() - os.stat(self.dir).st_mtime > self.STALE_SEC:
                        os.rmdir(self.dir)
                        continue
                except OSError:
                    continue
            if time.time() >= deadline:
                raise TimeoutError(f"{self.dir} is held")
            time.sleep(0.1)

    def __exit__(self, *exc):
        try:
            os.rmdir(self.dir)
        except OSError:
            pass
        return False


def pooled_providers():
    """Providers whose models.json apiKey is this pool's hook."""
    providers = (base.load_json(os.path.join(agent_dir(), "models.json"), {}) or {}).get("providers") or {}
    return [p for p in base.PROVIDERS
            if isinstance((providers.get(p) or {}).get("apiKey"), str)
            and providers[p]["apiKey"].startswith("!") and "pi-pool" in providers[p]["apiKey"]]


def cmd_adopt_logins(rest=()):
    """Prime reads auth.json before the models.json hook, so a stored /login for a
    pooled provider silently bypasses the pool. Move each such login into
    fallback.json, where it still serves when the whole pool cannot."""
    auth_path = os.path.join(agent_dir(), "auth.json")
    wanted = pooled_providers()
    if not wanted or not os.path.exists(auth_path):
        return 0
    moved = []
    with AuthJsonLock(auth_path):
        auth = base.load_json(auth_path)
        if not isinstance(auth, dict):
            return 0
        hits = [p for p in wanted if p in auth]
        if not hits:
            return 0
        with base.Flock(os.path.join(base.POOL, "fallback.lock"), timeout=base.INDEX_LOCK_TIMEOUT):
            fb = load_fallback()
            stamp = time.strftime("%Y%m%d-%H%M%S")
            os.makedirs(os.path.join(base.POOL, "backups"), mode=0o700, exist_ok=True)
            for p in hits:
                if fb.get(p):
                    base.save_json(os.path.join(base.POOL, "backups", f"fallback.{p}.{stamp}.json"), fb[p])
                fb[p] = auth.pop(p)
                moved.append(p)
            base.save_json(base.FALLBACK, fb)
        base.save_json(auth_path, auth)
    base.log("adopted_logins", providers=moved)
    print(f"moved the stored {', '.join(moved)} login into the pool fallback; the pool now serves "
          f"{'these providers' if len(moved) > 1 else 'this provider'}")
    return 0


def apply_refusal(provider, account, refusal, cfg, now):
    """Cool an API-refused account down in the pool."""
    until = now + cfg["refused_cooldown_sec"]
    with limited.pool_lock():
        state = registry.load_state()
        HookWriter(state).set_cooldown(provider, account.id, until, refusal)
        base.save_json(base.STATE, state)


def record_probe(state, account_id, result, expected, cfg, now):
    prov = state["providers"]["anthropic"]
    reasons = prov.get("cooldown_reasons") or {}
    if (reasons.get(account_id), prov["cooldowns"].get(account_id)) != expected:
        return False
    if isinstance(result, base.ProbeRefused):
        HookWriter(state).set_cooldown("anthropic", account_id, now + cfg["refused_cooldown_sec"], result.reason)
        return True
    if isinstance(result, base.ProbeAccepted) and expected[0] is not None:
        prov["cooldowns"].pop(account_id, None)
        reasons.pop(account_id, None)
        return True
    return False


def cmd_probe(rest=()):
    """Probe every anthropic account with a still-valid access token for an
    API refusal, at most once per probe_interval_sec unless --force. It refreshes
    only the expired token of an account refused for its organization
    (probe_accounts). The extension runs this at session
    start, which is how a refusal is found before any request lands on it."""
    cfg, now = base.config(), time.time()
    with limited.pool_lock():
        state = registry.load_state()
        prov = state["providers"]["anthropic"]
        if "--force" not in rest and now - (prov.get("last_probe") or 0) < cfg["probe_interval_sec"]:
            return 0
        prov["last_probe"] = now
        base.save_json(base.STATE, state)
    lines = probe_accounts(registry.load_index("anthropic"), prov.get("cooldown_reasons") or {}, cfg, now)
    if lines:
        print("; ".join(lines))
    return 0


def probe_failed_reads(ids):
    """Probe the anthropic accounts whose usage read just failed. A revoked token
    fails the read with nothing in its reason, and an account with no fresh read
    is the one waiting trees are held for, so without this they waited until the
    next 6 h probe (2026-10-14: pool11@example.com's token was revoked at 02:53,
    91 of 114 waits in 30 min were for it, and the 05:57 probe freed them)."""
    cfg, now = base.config(), time.time()
    prov = registry.load_state()["providers"]["anthropic"]
    accounts = [a for a in registry.load_index("anthropic") if a.id in ids]
    probe_accounts(accounts, prov.get("cooldown_reasons") or {}, cfg, now)


def plan_check(a, token):
    """What Anthropic's profile says about an account refused for its organization: the reason it still names
    (base.plan_block), or None when it names none or cannot be read, which sends the count_tokens probe as before.
    The profile answers 200 for a refused account, where each count_tokens probe answers 403, and three 403s on
    one token from one address make Anthropic's edge answer that token's usage reads 429 for an hour. From 11-28
    (3856bfd34) the sampler sent each refused account one count_tokens probe a minute, 12,928 in 48 h, so the
    first usage read of a refused account from this box got the edge's 429 in place of Anthropic's own 403
    (11-29: claude-virev7 after 104 probes; ~/work/p449-429-cause/C.md). Keeps the profile's answer on the
    index record, which the Accounts row reads."""
    from . import usage
    subscription = usage.read_subscription(token)
    block = base.plan_block(subscription)
    if block is None:
        base.log("probe_fallback", account=a.label,
                 why="the profile names no reason" if subscription else "the profile read failed or has another shape")
    if subscription:
        try:
            with base.index_lock("anthropic"):
                base.update_account("anthropic", a.id, lambda rec: base.keep_plan(rec, subscription, int(time.time() * 1000)))
        except TimeoutError:
            pass
    return block


def probe_accounts(accounts, reasons, cfg, now):
    """Probe each account, cool a refused one down and free one accepted again.
    Logs one probe event and returns its lines. An account refused for its organization is asked for its
    profile first (plan_check): while the profile names the reason it stays refused and gets no count_tokens
    probe, and once the profile names none, or cannot be read, the count_tokens probe decides in the same run."""
    lines = []
    for a in accounts:
        if a.needs_reauth:
            continue
        if reasons.get(a.id) == base.OAUTH_OFF:
            # An account refused for its organization is checked at every hour, so its token is refreshed when
            # it has expired. Until 11-29 the check skipped an expired token, which left 16 of each 24 h
            # unchecked: the 24 h cooldown then ran out and the account read as usable for up to a minute
            # (11-29: 6 usage reads of refused accounts, and the CLIProxy sync took claude12 as serving).
            try:
                token = credential_for(a, cfg)[0]
            except Exception as e:
                base.log("probe_no_token", account=a.label, error=str(e)[:160])
                continue
        else:
            try:
                creds = base.KeychainAdapter(a.cred.service).read()
            except Exception:
                continue
            if not creds or (creds.get("expiresAt") or 0) / 1000 - now < 60:
                continue
            token = creds["accessToken"]
        prov = registry.load_state()["providers"]["anthropic"]
        expected = (reasons.get(a.id), prov["cooldowns"].get(a.id))
        block = plan_check(a, token) if expected[0] == base.OAUTH_OFF else None
        result = base.ProbeRefused(base.OAUTH_OFF) if block else base.anthropic_probe(token, infer=expected[0] == base.NEEDS_TERMS)
        if isinstance(result, base.ProbeUnavailable):
            continue
        try:
            with limited.pool_lock():
                state = registry.load_state()
                changed = record_probe(state, a.id, result, expected, cfg, now)
                if changed:
                    base.save_json(base.STATE, state)
        except TimeoutError:
            # The next probe reads the account again. Uncaught, a busy flock failed 96 of 1,500 runs of Komodo's
            # m02-pi-pool-sample job from 11-25 04Z to 11-26 and dropped every probe after the busy account.
            base.log("probe_lock_busy", account=a.label)
            continue
        if changed and isinstance(result, base.ProbeRefused):
            lines.append(f"{a.label}: {result.reason}" + (f" (profile: {block})" if block else ""))
        elif changed:
            lines.append(f"{a.label}: accepted again")
            base.log("probe_return", account=a.label, was=expected[0])
    base.log("probe", results=lines)
    return lines


# ---------------------------------------------------------------------- vend
def switch_why(d, account):
    """Why a tree left its account, for the switch log line."""
    if account.id != d.account.id:
        return "credential"
    if getattr(d, "left", None):
        return d.left[1]
    if d.reason in ("session_pin", "pool_pin"):
        return "pin"
    return d.reason


def iso(epoch):
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(epoch))


def booked_wait(state, key, provider, accounts):
    """Raise the tree's booked slot wait when its caller sleeps on exit 75. With the pool flock busy the hook cannot
    decide, and a tree that waits for an account keeps its booked slot until a locked hold moves it, so this is the
    answer the locked path would most likely give. Raised as lock_wait_timeout instead, the wait was an error: from
    11-25 22:35Z to 11-26 03:22Z gpt guy's pi-durable tree 245d5c7b waited for an account on 1 usable Anthropic account
    of 42, and each of its 19 error entries read lock_wait_timeout, so the turn looked stuck on a lock for 5 hours."""
    if not waits_on_exit_75(key) or state.get("version") != 2:
        return
    tree = sched.tree_for(state, key, provider)
    if not tree.wait:
        return
    account_id, slot_at, _ = tree.wait
    label = next((a.label for a in accounts if a.id == account_id), account_id or "no account yet")
    base.log("vend_lock_busy_wait", provider=provider, account=label, slot_at=iso(slot_at), session=key.key)
    raise base.SlotWait(f"pi-pool: this session waits for a slot on {label} at {iso(slot_at)}", slot_at)


def last_vend_account(state, key, provider, accounts, now):
    """The last vended account when it still serves and matches manual selection.
    An Off account serves only an explicit manual selection."""
    if key is None or state.get("version") != 2:
        return None
    last = (((state.get("sessions") or {}).get(key.key) or {}).get("vends") or {}).get(provider)
    prov = (state.get("providers") or {}).get(provider)
    if not last or not prov:
        return None
    tree = sched.tree_for(state, key, provider)
    manual = tree.pin or tree.pool_pin
    if tree.wait or (manual and last["account_id"] != manual):
        return None
    cfg = base.config()
    candidates = registry.with_pool_state(accounts, state, provider)
    candidates = registry.with_models(candidates, registry.session_models(state, key, provider, cfg, now), cfg)
    account = next((a for a in candidates if a.id == last["account_id"]), None)
    if account is None:
        return None
    if manual:
        account = dataclasses.replace(account, disabled=False)
    if sched.serve_reason(account, prov.get("cooldowns") or {}, now):
        return None
    return account


@dataclasses.dataclass(frozen=True)
class NoRoom:
    """No account with room serves the tree's model, and no_model_room is "fail"."""
    text: str


def decision(state, key, provider, accounts, cfg, now):
    """(`decide` for this tree on `state`, the tree), with nothing written. A pi-durable tree that would wait, or find no
    account, because the accounts with room lack its model follows no_model_room: "switch" takes the account with room
    that lists other models, and "fail" gives a NoRoom that names each account's reason."""
    accounts = registry.with_pool_state(accounts, state, provider)
    accounts = registry.with_models(accounts, registry.session_models(state, key, provider, cfg, now), cfg)
    tree = sched.tree_for(state, key, provider)
    cooldowns = dict(state["providers"][provider]["cooldowns"])
    book = sched.book_for(state, provider, key, cfg, now)
    d = sched.decide(tree, accounts, book, cooldowns, cfg, now)
    mode = cfg["no_model_room"]
    if mode == "wait" or not waits_by_exit(key) or not (d is None or isinstance(d, sched.Wait)):
        return d, tree
    lacking = {a.id: a for a in accounts if a.unserved and a.models}
    other = sched.decide(tree, [dataclasses.replace(a, unserved=None) if a.id in lacking else a for a in accounts],
                         book, cooldowns, cfg, now)
    if not isinstance(other, (sched.Stay, sched.Admit)) or other.account.id not in lacking:
        return d, tree
    if mode == "switch":
        return other, tree
    model = lacking[other.account.id].unserved
    why = []
    for a in accounts:
        if a.unserved:
            why.append(f"{a.label} does not serve {a.unserved}")
        elif isinstance(d, sched.Wait) and a.id == d.slot_account.id:
            why.append(f"{a.label} has its first free slot at {utc(d.slot_at)}")
        else:
            why.append(f"{a.label} is {sched.admit_reason(a, cooldowns, cfg, now, tree.priority) or 'busy'}")
    return NoRoom(f"pi-pool: no {provider} account with room serves {model}, and no_model_room is fail: "
                  + ", ".join(why) + "."), tree


def utc(epoch):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(epoch))


def note_host(state, key):
    """File on the tree the address `pi-pool serve` forwarded this run from (remote.CLIENT_ENV), or drop it for a run of this
    machine, so a wake for the tree reaches the machine its sessions run on (turns.wake_slot). Returns True when it changed."""
    from . import remote
    rec = state["sessions"].get(key.key) if key else None
    if rec is None:
        return False
    host = os.environ.get(remote.CLIENT_ENV) or None
    if rec.get("host") == host:
        return False
    if host:
        rec["host"] = host
    else:
        rec.pop("host", None)
    return True


def note_model(state, key, provider, model, cfg, now):
    """File the model one request of the tree runs, as `pi-pool model` does for a Prime session, with the time its session
    last asked (`seen`), and drop the tree's entries past pin_ttl_sec. pi-host's durable provider names it in MODEL_ENV on each request: from 10-30 22:32Z to 11-01 12:00Z
    pi-durable:4a871e83 recorded no model and took ungsugoe5, whose plan lacks gpt-6.1-sol, and each turn failed in
    about 1 s. Returns whether state changed."""
    if key is None or not model:
        return False
    source = key.active_id or key.key
    rec = HookWriter(state)._rec(key, now)
    changed = registry.prune_models(rec, cfg, now)
    models = rec.setdefault("models", {})
    # An entry with no worker and no `seen` is from before 12-01 or from the extension at session_start; from here on,
    # a request of its session keeps it live, so a sub-session that ended stops holding the tree's Fable cap.
    for entries in models.values():
        for e in entries.values():
            if e.get("pid") is None and "seen" not in e:
                e["seen"] = registry.model_seen(e)
                changed = True
    entry = (models.get(provider) or {}).get(source) or {}
    # `seen` moves at most once per half active_session_sec, so a waiting session's asks rewrite no state.json between.
    if entry.get("model") == model and now - entry.get("seen", 0) <= cfg["active_session_sec"] / 2:
        return changed
    for entries in models.values():
        entries.pop(source, None)
    models.setdefault(provider, {})[source] = {"model": model, "at": entry.get("at", now) if entry.get("model") == model else now, "seen": now}
    for p in [p for p, entries in models.items() if not entries]:
        del models[p]
    return True


def say_models(state, key, provider, account, cfg, now):
    """For a pi-durable tree that no_model_room "switch" put on an account that lacks its model, the account's models on
    stderr, so its provider runs the request on the first of them it knows."""
    if not waits_by_exit(key):
        return
    fitted = registry.with_models(registry.with_pool_state([dataclasses.replace(account, unserved=None)], state, provider),
                                  registry.session_models(state, key, provider, cfg, now), cfg)[0]
    if fitted.unserved and fitted.models:
        sys.stderr.write(f"pi-pool-token: models: {json.dumps(list(fitted.models))}\n")
        sys.stderr.flush()


def no_account_error(state, key, provider, accounts, cfg, now):
    """The hook's error when no account can serve the tree now or later. It names each account's reason when one
    of them cannot serve the tree's model, so the turn fails once with the cause instead of retrying."""
    accounts = registry.with_pool_state(accounts, state, provider)
    accounts = registry.with_models(accounts, registry.session_models(state, key, provider, cfg, now), cfg)
    unserved = next((a.unserved for a in accounts if a.unserved), None)
    if unserved is None:
        return f"no {provider} account can serve this session"
    cooldowns = state["providers"][provider]["cooldowns"]
    why = [f"{a.label} does not serve {a.unserved}" if a.unserved else f"{a.label} is {sched.credential_reason(a, cooldowns, now) or 'full with no known reset'}"
           for a in accounts]
    return f"no {provider} account can serve {unserved}: " + ", ".join(why)


def manual_mark(tree):
    """{"manual": True} for a tree pinned to one account, for its parked and unparked lines. A pinned tree's return
    to its own account writes no vend line, so on 10-22 the Whole system duty read 01a11ba8, pinned to claude8 and
    waiting for its 16:30Z reset, as passed by 01a1180e, an Auto tree that entered claude19 at 15:20Z."""
    return {"manual": True} if tree.pin or tree.pool_pin else {}


def budget_mark(d):
    """{"budget": True} for a wait R6 holds on the tree's own account, for its parked and wait lines. On 10-29 01a17e52, out of moves,
    waited on claude-virev12 from 19:15Z for its 20:10Z reset, and the Whole system duty read it as passed by trees that entered claude22."""
    return {"budget": True} if d.budget else {}


def schedule(state, key, provider, accounts, cfg, now, admit_now=True):
    """Run `decide` for this tree and write what it takes, under the pool flock
    the caller holds: an admission takes its cell, a wait its slot. With
    `admit_now` false (`pi-pool limited` and `refused`, whose retry vends a second
    later) an admission is held as a wait due now. Returns the decision, the tree
    and whether state changed."""
    d, tree = decision(state, key, provider, accounts, cfg, now)
    writer = HookWriter(state)
    if key is None or d is None or isinstance(d, (sched.Blocked, NoRoom)):
        return d, tree, False
    if isinstance(d, sched.Wait):
        # One line per refused request, for the Whole system duty: `room` names the accounts the rules let this
        # tree enter now but for a cell, so a refusal with room is a turn held while the pool has accounts free.
        # `manual` marks a tree pinned to one account, which waits for that account outside Auto's order.
        # `since` is the wait start R5 ranks the tree by (sched.tree_rank), so the duty reads a park that began before the
        # log tail it reads: at 23:27Z on 11-07 its 8 MB tail began at about 20:40Z, and it read 9 trees waiting since 19:15Z
        # to 20:37Z as passed for 91 to 116 min by trees waiting since 18:52Z, since their first lines in the tail came later.
        base.log("parked", provider=provider, session=key.key, at=round(now, 1), account=d.slot_account.label,
                 slot_at=round(d.slot_at), since=round(sched.tree_rank(tree, now)[1], 1), priority=tree.priority,
                 room=[a.label for a in d.room], **manual_mark(tree), **budget_mark(d))
    elif tree.wait and admit_now:
        base.log("unparked", provider=provider, session=key.key, at=round(now, 1), account=d.account.label, **manual_mark(tree))
    if isinstance(d, sched.Admit) and admit_now:
        # A tree that enters its own cell up to 2 s early (own_cell) books that cell, so it does not read free. On 10-28 01a15427
        # entered its 21:14:00Z claude-virev5 cell at 21:13:58.7Z, and 01a14210 took the cell at 21:14:01Z ahead of four trees.
        own = tree.wait is not None and tree.wait[0] == d.account.id and now < tree.wait[1] <= now + 2
        writer.admit(key, provider, d.account.id, tree.wait[1] if own else now)
        rebook_displaced(state, key, provider, d.account.id, tree.wait[1] if own else now, accounts, cfg, now)
        if tree.wait and tree.wait[0] and (tree.wait[1] > now + OWN_CELL_EARLY_SEC or tree.wait[0] != d.account.id):
            # The tree enters ahead of the cell it waited for, or another account, so its cell opens to the next tree in line. Its
            # wait moves to the cell it enters until the vend drops it, so it no longer holds the old one, and it keeps its place
            # if the vend fails.
            writer.set_wait(key, provider, d.account.id, now, now)
            refill_left(state, tree, provider, accounts, cfg, now, d.account.id)
        return d, tree, True
    if isinstance(d, sched.Admit):
        writer.set_wait(key, provider, d.account.id, now, now)
        rebook_displaced(state, key, provider, d.account.id, now, accounts, cfg, now)
        refill_left(state, tree, provider, accounts, cfg, now, d.account.id)
        return d, tree, True
    if isinstance(d, sched.Wait) and (tree.wait is None or tree.wait[:2] != (d.slot_account.id, d.slot_at)):
        writer.set_wait(key, provider, d.slot_account.id, d.slot_at, now)
        rebook_displaced(state, key, provider, d.slot_account.id, d.slot_at, accounts, cfg, now)
        base.log("wait", provider=provider, session=key.key, account=d.slot_account.label,
                 slot_at=iso(d.slot_at), priority=tree.priority, vend=d.vend and d.vend.label,
                 left=d.left and d.left[1], **budget_mark(d))
        refill_left(state, tree, provider, accounts, cfg, now)
        return d, tree, True
    return d, tree, False


def rebook_displaced(state, key, provider, account_id, at, accounts, cfg, now):
    """`key` took the cell at `at` on `account_id`. A tree that waits for that cell and ranks behind it no longer holds it
    (`sched.cell_taken`), so it moves now to the first cell its rank opens, and a tree that moves takes its new cell from any tree
    ranked behind it the same way. Until 11-23 the displaced tree kept its wait until it asked at its old cell, and a tree ranked
    behind it took the cell it would have moved to: 01a205b4-799e took 01a205b5-d56b's 06:24:00Z claude-virev11 cell at 06:22:01Z,
    01a205b5-e3b8, ranked behind d56b, took the free 06:24:00Z claude-virev12 cell at 06:23:19Z, and d56b waited until 06:42Z. A tree
    moved to an earlier cell than it held, or admitted now, is woken (`flush_wakes`). Returns the trees moved."""
    moved, todo, seen = [], [(account_id, at, key.key if key else None)], set()
    by_id = {a.id: a for a in accounts}
    while todo:
        account_id, at, taker = todo.pop(0)
        held = by_id.get(account_id)
        rec = state["sessions"].get(taker) if taker else None
        wait = ((rec or {}).get("wait") or {}).get(provider)
        if held is None or rec is None:
            continue
        sp = sched.slot_spacing(held, cfg)
        # A tree with no wait (one admitted on its first ask) ranks by now, as in sched.tree_rank.
        rank = (sched.PRIORITY_RANK.get(rec.get("priority") or "normal", 1), wait["since"] if wait else now, taker)
        behind = sorted((sched.PRIORITY_RANK.get(r.get("priority") or "normal", 1), w["since"], k)
                        for k, r in state["sessions"].items() if k != taker and k not in seen
                        for w in [(r.get("wait") or {}).get(provider) or {}]
                        if w.get("account") == account_id and int(w["slot_at"] // sp) == int(at // sp) and w["slot_at"] > now)
        for r_k in behind:
            if r_k <= rank:
                continue
            k = r_k[2]
            seen.add(k)
            r = state["sessions"][k]
            other = registry.SessionKey(k, r.get("uuid"), r.get("active_id"))
            old = r["wait"][provider]["slot_at"]
            d, _ = decision(state, other, provider, accounts, cfg, now)
            if isinstance(d, sched.Admit):
                new_account, new_at = d.account.id, now
            elif isinstance(d, sched.Wait):
                new_account, new_at = d.slot_account.id, d.slot_at
            else:
                continue
            HookWriter(state).set_wait(other, provider, new_account, new_at, now)
            moved.append(k)
            # `taker` is the tree just ahead in this chain; `root` is the tree whose request started it. On 12-02 81 of
            # e39b76ee's 86 rebooked lines named 01a23751, another low tree, while 79 of the 86 chains began at a high or
            # normal tree that joined the line (p545).
            base.log("rebooked", provider=provider, session=k, taker=taker, root=key.key if key else None,
                     account=by_id[new_account].label, slot_at=round(new_at, 1), was=round(old, 1))
            if new_at < old:
                _wakes.append(["--each", k])
            todo.append((new_account, new_at, k))
    return moved


def refill_left(state, tree, provider, accounts, cfg, now, entered=None):
    """`refill` the account of the cell `tree` held before this request, when that cell is still ahead, or is the current cell
    and the tree did not enter that account (`entered`): the tree now waits for another cell or entered an account. On 11-01
    01a115e2, high, held claude16's 04:00:00Z cell and at 04:00:01Z R6 kept it waiting on claude-virev18. The cell was due, so no
    refill ran, and pi-durable:25129c13, normal and waiting since 02:00:19Z, took it at 04:00:01.8Z on its 30 s retry while
    01a191fb, normal and waiting since 01:45:15Z, slept until its 04:02:00Z cell."""
    if not (tree.wait and tree.wait[0]):
        return
    held = next((a for a in accounts if a.id == tree.wait[0]), None)
    current = (held is not None and tree.wait[0] != entered
               and int(tree.wait[1] // sched.slot_spacing(held, cfg)) >= int(now // sched.slot_spacing(held, cfg)))
    if tree.wait[1] > now + OWN_CELL_EARLY_SEC or current:
        refill(state, provider, tree.wait[0], accounts, cfg, now, tree.wait[1])


# The root of a pi-durable thread's tree (packages/pi-host/src/durable/README.md). Its provider waits for a slot only on the
# hook's exit 75 and retries a 429 on pi-durable's backoff, so a token for its refused account sends one more 429 a minute.
DURABLE_TREE_PREFIX = "pi-durable:"


def waits_by_exit(key):
    """True for a tree whose caller waits for its slot on the hook's exit 75 alone and gets no token of its refused account
    meanwhile. On 10-29 pi-durable:72ba1ed2 waited from 07:59Z to 10:12Z for a cell, took a claude8 token at each ask and sent
    136 requests that came back 429, one a minute, since its provider retried each 429 after 60 s and not at its slot."""
    return key is not None and key.key.startswith(DURABLE_TREE_PREFIX)


def waits_on_exit_75(key):
    """True when the caller of a waiting tree sleeps until its slot on the hook's exit 75, so the hook gives it no token
    of its refused account: a pi-durable tree (`waits_by_exit`), or any caller of src/core/pool-cli.ts on this machine,
    which names its tree in PI_POOL_SESSION_KEY (`pi-pool serve` sets that key too, with PI_POOL_REMOTE off, for a
    session of another machine). The Pi extension's sessions in pi-host got the refused token: 01a17e5d sent 1,884 429s
    from 11-10 to 11-12 and 68 in the 24 h to 11-14 18:30Z, one a minute, since Pi retries a 429 on its own backoff and
    waits for its slot only on exit 75 (src/core/pool-cli.ts `credential`)."""
    from . import remote
    return waits_by_exit(key) or (key is not None and bool(os.environ.get(remote.KEY_ENV))
                                  and os.environ.get(remote.OFF_ENV) != "off")


def bills_credits(provider, account):
    """True for a Codex account whose plan is used up. ChatGPT bills such a request to the account's paid credits and
    answers 200, so a waiting tree that got its token would run on credits instead of getting the 429 that makes it wait.
    From 10-30 to 11-02 tree 01a14210 logged "parked" on sieunpark77, whose week read 100%, at each turn and ran
    gpt-6-astra anyway, and ChatGPT billed its session id 2,042 credits (wham/usage/credit-usage-events)."""
    return provider == "openai-codex" and max(account.session_pct, account.weekly_pct) >= 100


# How far ahead a tree's cell has to be for its leaving to open it to another tree: own_cell lets a tree enter its cell 2 s early.
OWN_CELL_EARLY_SEC = 2
# The trees `refill` found in line for a cell that opened, one list per opened cell, for `flush_wakes` to wake once the pool flock is free.
_wakes = []


def refill(state, provider, account_id, accounts, cfg, now, opened_at=None):
    """A cell on `account_id` opened ahead of trees that wait for later ones: the tree that held it left it (`opened_at`, its time),
    or ranks lower since `pi-pool priority` (`opened_at` None). R5 gives the cell by priority, then wait start, whatever account each
    tree waits for, so the first tree in that order whose next request would enter `account_id` now or get an earlier cell on it is
    booked into that cell at once, as `book_line` books a read's cells, and a tree ranked behind it that asks first finds the cell
    taken. The cell the booked tree held opens in turn and goes the same way, so each step reads only the trees whose cell is later
    than the one that opened. `flush_wakes` wakes each booked tree.
    Until 12-03 the cell went to whichever tree asked first. A wake reaches no pi-durable tree, which asks on its own 30 s poll, and
    the trees woken were only those that waited for `account_id`. At 00:28:00Z on 12-03 pi-durable:27d3518a, low and waiting since
    22:31:42Z for claude-virev4's 01:16Z cell, took the claude-virev4 cell that opened at 00:28:00Z, while 35 low trees waiting since
    before it, such as pi-durable:5b4bb008 (since 22:31:00Z, claude-virev6's 01:16Z cell, room claude-virev4), waited 10 to 22 min
    more (d7 queue_holds_30 35). On 10-28 01a18453 went from high to normal at 21:23:27Z, which opened its 21:26:00Z
    claude-virev5 cell, and 01a15c6c, asking at 21:24:00Z, took it while 01a11af8, normal and waiting since 21:04:11Z (01a15c6c
    since 21:04:40Z), slept until its 21:44:00Z cell. Returns the trees booked, in line order."""
    labels = {a.id: a.label for a in accounts}
    booked, todo, seen = [], [(account_id, opened_at)], set()
    while todo:
        account_id, opened_at = todo.pop(0)
        if (account_id, opened_at) in seen:
            continue
        seen.add((account_id, opened_at))
        # A tree whose cell is due enters it anyway, and one whose cell is not after the opened cell gains nothing from it.
        waiters = sorted((sched.PRIORITY_RANK.get(rec.get("priority") or "normal", 1), w["since"], k)
                         for k, rec in state["sessions"].items()
                         for w in [(rec.get("wait") or {}).get(provider) or {}]
                         if w.get("account") and w["slot_at"] > now + OWN_CELL_EARLY_SEC
                         and (opened_at is None or w["slot_at"] > opened_at))
        for _, _, k in waiters:
            rec = state["sessions"][k]
            key = registry.SessionKey(k, rec.get("uuid"), rec.get("active_id"))
            d, tree = decision(state, key, provider, accounts, cfg, now)
            if isinstance(d, sched.Admit) and d.account.id == account_id:
                slot_at = now
            elif isinstance(d, sched.Wait) and d.slot_account.id == account_id and d.slot_at < tree.wait[1]:
                slot_at = d.slot_at
            else:
                continue
            HookWriter(state).set_wait(key, provider, account_id, slot_at, now)
            rebook_displaced(state, key, provider, account_id, slot_at, accounts, cfg, now)
            booked.append(k)
            # `cells` names the booked tree's new cell, which d7 reads as its cell until it asks again (`book_line`).
            base.log("cell_opened", provider=provider, account=labels.get(account_id, account_id), line=[k], booked=True,
                     cells={k: round(slot_at, 1)})
            todo.append((tree.wait[0], tree.wait[1]))
            break
    if booked:
        _wakes.append(["--each", *booked])
    return booked


def book_line(state, provider, account_ids, accounts, cfg, now):
    """Each of `account_ids` may take trees again (`book_opened`), before the cells the waiting trees hold. R5
    gives its cells to the waiting trees by priority, then wait start, whatever account each one waits for, so each tree whose next
    request would get an earlier cell on one of them, first in line first, is booked into that cell now, and the trees ranked behind
    it see the cell taken. `flush_wakes` wakes each booked tree, and a cell a booked tree left on another account opens to that
    account's line (`refill`). Before this, a read woke nobody, and the first tree that asked took the account's cells: at 08:32:28Z
    on 11-03 01a1a06a, normal and waiting since 08:27:18Z, started a read of claude-virev4 that showed room and entered it a second
    later, while six normal trees waiting since 08:23:29Z to 08:27:16Z slept until their own cells on other accounts, 10 to 15 min
    more. Returns the trees booked, in line order."""
    read = set(account_ids)
    waiters = sorted((sched.PRIORITY_RANK.get(rec.get("priority") or "normal", 1), w["since"], k)
                     for k, rec in state["sessions"].items()
                     for w in [(rec.get("wait") or {}).get(provider) or {}]
                     if w.get("account") and w["slot_at"] > now + OWN_CELL_EARLY_SEC)
    booked, by_account, left = [], {}, []
    for _, _, k in waiters if read else ():
        rec = state["sessions"][k]
        key = registry.SessionKey(k, rec.get("uuid"), rec.get("active_id"))
        d, tree = decision(state, key, provider, accounts, cfg, now)
        if isinstance(d, sched.Admit) and d.account.id in read:
            account_id, slot_at = d.account.id, now
        elif isinstance(d, sched.Wait) and d.slot_account.id in read and d.slot_at < tree.wait[1]:
            account_id, slot_at = d.slot_account.id, d.slot_at
        else:
            continue
        HookWriter(state).set_wait(key, provider, account_id, slot_at, now)
        booked.append(k)
        by_account.setdefault(account_id, {})[k] = slot_at
        if tree.wait[0] != account_id:
            left.append((tree.wait[0], tree.wait[1]))
    if booked:
        _wakes.append(["--each", *booked])
    labels = {a.id: a.label for a in accounts}
    # `cells` names each booked tree's new cell, which no parked line shows until the tree asks again, so d7 can read a tree that
    # asks after it as asleep past its own cell. On 11-22 claude3's 04:43:47Z reset booked 01a0cc38, a Mac tree no wake reaches,
    # into claude3 at once; it asked next at 05:00:02Z, and d7 read it as passed for 16.5 min by the tree booked after it.
    for account_id, cells in by_account.items():
        base.log("cell_opened", provider=provider, account=labels.get(account_id, account_id), line=list(cells), booked=True,
                 cells={k: round(at, 1) for k, at in cells.items()})
    for held, at in sorted(left):
        if held not in read:
            refill(state, provider, held, accounts, cfg, now, at)
    return booked


def book_opened(provider, account_ids):
    """`book_line` for accounts that may take trees again, under the pool flock: a usage read landed (`pi-pool refresh` and
    `sample`), a sign-in filed a credential (`file_login`), or `pi-pool on` or `unlimited` ran. A flock that stays busy past
    STATE_LOCK_TIMEOUT skips the booking, and each tree takes the accounts' cells when it asks, as before."""
    if not account_ids:
        return []
    cfg = base.config()
    try:
        accounts = registry.load_index(provider)
        with limited.pool_lock():
            state, now = registry.load_state(), time.time()
            booked = book_line(state, provider, account_ids, accounts, cfg, now)
            if booked:
                base.save_json(base.STATE, state)
    except TimeoutError:
        base.log("book_read_busy", provider=provider, accounts=list(account_ids))
        return []
    flush_wakes()
    return booked


def flush_wakes():
    """Start `pi-pool wake-slot` for each list `refill` or `book_line` made, apart from this process, once the caller let go of the
    pool flock."""
    from . import turns
    while _wakes:
        line = _wakes.pop(0)
        if turns.can_wake():
            subprocess.Popen([sys.executable, "-B", os.path.join(base.CODE_ROOT, "bin", "pi-pool"), "wake-slot", *line],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True, env=turns.wake_env())


def reads_due(state, provider, accounts, cfg, now):
    """The accounts that would take a tree but for an unsampled 5h figure, and that
    no read started for in the last REFRESH_TIMEOUT_SEC."""
    prov = state["providers"][provider]
    reading, cooldowns = prov.get("usage_reads") or {}, prov["cooldowns"]
    return [a for a in registry.with_pool_state(accounts, state, provider)
            if sched.admit_reason(a, cooldowns, cfg, now) == "unsampled"
            and now - reading.get(a.id, 0) > registry.REFRESH_TIMEOUT_SEC]


def start_usage_read(provider, accounts):
    """`pi-pool refresh` these accounts in its own session, detached from the hook's
    pipes, so the hook returns its token at once and the read outlives it."""
    subprocess.Popen([sys.executable, "-B", os.path.join(base.CODE_ROOT, "vend.py"), "--cli", "refresh",
                      *(a.id for a in accounts), "--provider", provider, "--json", "--background"],
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     start_new_session=True)
    base.log("usage_read", provider=provider, accounts=[a.label for a in accounts])


def vend(provider):
    """Decide one account for this session tree and write its access token to
    stdout. stdout is the token and nothing else; every other byte goes to
    the log.

    Lock discipline: take the pool flock to read, prune, decide and write the
    admission or wait, release it, fetch or refresh the credential under
    the index lock, then re-take the pool flock to record the vend. The
    pool flock is never held across a refresh, so `pi-pool use` never queues
    behind one. A tree that stays on its account with a file credential that
    needs no refresh records its vend in the first hold (`stay_now`). When the flock stays busy past STATE_LOCK_TIMEOUT, the tree keeps
    the account it was last vended, if that account can still serve.

    A tree that waits gets its own account while the provider refuses it, so the
    request comes back as a 429 that writes no cache and `pi-pool limited` hands
    the extension the slot time. With no such account, for a caller that sleeps
    on exit 75 (`waits_on_exit_75`), when that account would bill credits instead of refusing
    (`bills_credits`), or when the pool already holds that account's 429, the hook exits non-zero
    with no token, and the extension or the durable provider turns that failure into the same wait.
    """
    from . import remote
    deadline = time.monotonic() + remote.TOKEN_WAIT_SEC
    cfg = base.config()
    accounts = registry.load_index(provider)
    key = registry.session_key()
    parent_pid = os.getppid()
    parent = (parent_pid, (base.proc_info(parent_pid) or {}).get("start")) if key else None

    try:
        with limited.pool_lock():
            state = registry.load_state()
            now = time.time()
            pruned = HookWriter(state).prune(cfg, now)
            noted = note_model(state, key, provider, os.environ.get(base.MODEL_ENV), cfg, now)
            d, tree, wrote = schedule(state, key, provider, accounts, cfg, now)
            reads = reads_due(state, provider, accounts, cfg, now)
            HookWriter(state).start_reads(provider, [a.id for a in reads], now)
            token = stay_now(state, d, tree, key, provider, cfg, now, parent)
            hosted = note_host(state, key)
            if pruned or noted or wrote or reads or token or hosted:
                base.save_json(base.STATE, state)
    except TimeoutError:
        # save_json replaces state.json in one rename, so an unlocked read sees a whole file. A 429 still in the
        # limited spool counts, so the tree does not get back an account the provider just refused.
        unlocked = limited.unlocked_state()
        note_model(unlocked, key, provider, os.environ.get(base.MODEL_ENV), cfg, time.time())
        account = last_vend_account(unlocked, key, provider, accounts, time.time())
        if account is None:
            booked_wait(unlocked, key, provider, accounts)
            raise
        token, source = credential_for(account, cfg)
        base.log("vend_lock_busy", provider=provider, account=account.label, source=source, session=key.key)
        sys.stdout.write(token)
        return

    flush_wakes()
    if reads:
        try:
            start_usage_read(provider, reads)
        except OSError as e:
            base.log("usage_read_failed", provider=provider, error=str(e))
    if token:
        say_models(state, key, provider, d.account, cfg, now)
        sys.stdout.write(token)
        return
    if isinstance(d, NoRoom):
        base.log("no_model_room", provider=provider, session=key.key, text=d.text)
        raise base.NoModelRoom(d.text)
    if d is None:
        raise RuntimeError(no_account_error(state, key, provider, accounts, cfg, now))
    revalidated = None
    if provider == "anthropic" and isinstance(d, sched.Blocked) and d.reason == "cooldown":
        prov = state["providers"][provider]
        expected = ((prov.get("cooldown_reasons") or {}).get(d.account_id), prov["cooldowns"].get(d.account_id))
        selected = next((a for a in accounts if a.id == d.account_id), None)
        if selected and expected[0] in (base.NEEDS_TERMS, base.OAUTH_OFF, base.TOKEN_REJECTED, "forbidden (403)"):
            try:
                probe_token, probe_source = credential_for(selected, cfg)
            except Exception as e:
                base.log("account_unusable", provider=provider, account=selected.label, error=str(e))
            else:
                # measured: remote's 9 s precedes Prime's 10 s cap; reserve the reschedule and vend state locks.
                remaining = deadline - time.monotonic() - 2 * base.STATE_LOCK_TIMEOUT
                result = (base.anthropic_probe(probe_token, infer=expected[0] == base.NEEDS_TERMS, timeout=remaining)
                          if remaining > 0 else base.ProbeUnavailable())
                if not isinstance(result, base.ProbeUnavailable):
                    with limited.pool_lock():
                        state = registry.load_state()
                        changed = record_probe(state, selected.id, result, expected, cfg, time.time())
                        if changed:
                            base.save_json(base.STATE, state)
                        if changed and isinstance(result, base.ProbeAccepted):
                            revalidated = (selected.id, probe_token, probe_source)
                            tree = sched.tree_for(state, key, provider)
                            if (tree.pin or tree.pool_pin) != selected.id:
                                raise RuntimeError("manual account selection changed during revalidation; request again")
                            now = time.time()
                            d, tree, wrote = schedule(state, key, provider, accounts, cfg, now)
                            if wrote:
                                base.save_json(base.STATE, state)
    if isinstance(d, sched.Blocked):
        selected = next((a for a in accounts if a.id == d.account_id), None)
        label = selected.label if selected else d.account_id
        reason = ((state["providers"][provider].get("cooldown_reasons") or {}).get(d.account_id) or d.reason
                  if d.reason == "cooldown" else d.reason)
        raise RuntimeError(f"pinned {provider} account {label}: {reason}")
    if isinstance(d, sched.Wait):
        # An account whose 429 the pool already holds gets no request: it would only come back 429 again. From 11-25 19:30Z
        # to 12-02 19:35Z, 2,268 of 2,751 Prime and Pi session 429 reports came over a minute after the pool put that
        # account's 429 on file, 35 at a time when one slot_wake woke every parked session of a tree (01a23759, p545).
        if (d.vend is not None and not waits_on_exit_75(key) and not bills_credits(provider, d.vend)
                and d.vend.limited_until <= now):
            try:
                token, _ = credential_for(d.vend, cfg)
            except Exception as e:
                base.log("account_unusable", provider=provider, account=d.vend.label, error=str(e))
            else:
                sys.stdout.write(token)
                return
        raise base.SlotWait(f"pi-pool: this session waits for a slot on {d.slot_account.label} "
                            f"at {iso(d.slot_at)}", d.slot_at)

    order = [d.account] + list(d.fallbacks)
    errors = []
    for account in order:
        try:
            token, source = revalidated[1:] if revalidated and account.id == revalidated[0] else credential_for(account, cfg)
        except Exception as e:
            errors.append(f"{account.label}: {e}")
            base.log("account_unusable", provider=provider, account=account.label, error=str(e))
            continue
        reason = d.reason if account.id == d.account.id else ("switch" if tree.current else "new")
        entering = account.id != tree.current
        # Entering an account is rare (hours apart per tree), so it can afford one
        # no-spend probe; that is where an organization-level OAuth refusal shows
        # up, which usage figures and needsReauth never reflect.
        if provider == "anthropic" and revalidated is None and (source == "refreshed" or entering):
            result = base.anthropic_probe(token)
            if isinstance(result, base.ProbeRefused):
                errors.append(f"{account.label}: {result.reason}")
                base.log("account_refused", provider=provider, account=account.label, error=result.reason)
                apply_refusal(provider, account, result.reason, cfg, now)
                continue
        prev = vended = None
        try:
            with limited.pool_lock():
                state = registry.load_state()
                writer = HookWriter(state)
                prev = ((state["sessions"].get(key.key) or {}).get("vends") or {}).get(provider) if key else None
                if key and account.id != d.account.id:
                    writer.admit(key, provider, account.id, now)
                # A move is read from this hold's state, so a second hook of the tree that decided the same switch
                # in its first hold, before the first hook recorded it, charges no second move.
                vended = writer.record_vend(key, provider, account, source, reason, d.shadowed, now, parent,
                                            moved=bool(prev) and prev.get("account_id") != account.id) if key else None
                base.save_json(base.STATE, state)
        except TimeoutError:
            # The token is valid; a vend left off the record only skews the next decision.
            base.log("vend_unrecorded", provider=provider, account=account.label, session=key and key.key)
        flush_wakes()
        # The hook runs on every provider request, so a line per vend would be a log of
        # thousands. Log the transitions only: a tree entering an account.
        # `why` says why the pin in `shadowed` did not serve (depleted, limited, busy, ...).
        if vended is None or vended["n"] == 1:
            base.log("vend", provider=provider, account=account.label, source=source,
                     reason=reason, shadowed=d.shadowed and d.shadowed[0],
                     why=d.shadowed and d.shadowed[1],
                     previous=(prev or {}).get("email"), session=key and key.key)
        if prev and prev.get("account_id") != account.id:
            # One line per move of one tree: `pi-pool status` and the chat
            # health review count these.
            base.log("switch", provider=provider, session=key.key, previous=prev.get("email"),
                     account=account.label, reason=reason, why=switch_why(d, account),
                     scores=dict(getattr(d, "scores", ())[:6]))
        say_models(state, key, provider, account, cfg, now)
        sys.stdout.write(token)
        return

    raise RuntimeError("no usable account; " + "; ".join(errors))
