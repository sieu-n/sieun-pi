"""What the provider answered an account's last usage read or reset check, as the Accounts page shows it
(owner, #sw-factory-build p249, 11-28: a refreshed row kept reading "Usage 6d 5h old"). Every HTTP call is
faked; no network."""
import contextlib, io, json, os, tempfile, time, unittest, unittest.mock, urllib.error, urllib.request

from fixture_isolation import isolate_test_module
import test_core  # noqa: F401  (loads vend.py with an isolated pool folder)
from vend.pool import base, limit_resets, registry, sched, status_view, usage, vending


def setUpModule():
    isolate_test_module()


OAUTH_OFF = {"type": "error", "error": {"type": "permission_error",
                                        "message": "OAuth authentication is currently not allowed for this organization."}}
GOOD = {"five_hour": {"utilization": 40.0, "resets_at": "2027-01-15T10:00:00Z"},
        "seven_day": {"utilization": 12.0, "resets_at": "2027-01-20T10:00:00Z"}}


def http_error(url, code, body, headers=None):
    return urllib.error.HTTPError(url, code, "", headers or {}, io.BytesIO(json.dumps(body).encode()))


class UsageReadAnswer(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = self.tmp.name
        self.answers = []
        for patch in (
                unittest.mock.patch.dict(base.INDEX, {"anthropic": os.path.join(d, "anthropic.json")}),
                unittest.mock.patch.dict(base.INDEX_LOCK, {"anthropic": os.path.join(d, "a.lock")}),
                unittest.mock.patch.object(base, "ACCOUNTS", d),
                unittest.mock.patch.object(base, "log", lambda *a, **k: None),
                unittest.mock.patch.object(base, "kc_read", lambda service: json.dumps({"claudeAiOauth": {}})),
                unittest.mock.patch.object(vending, "credential_for", lambda a, cfg, refresh=True, rejected=None: ("token", "store")),
                unittest.mock.patch.object(urllib.request, "urlopen", self.urlopen)):
            patch.start()
            self.addCleanup(patch.stop)
        base.write_index("anthropic", {"version": 1, "accounts": [{"id": "a", "label": "a@x", "email": "a@x", "windows": []}]})

    def urlopen(self, req, timeout=None):
        code, body, headers = self.answers.pop(0)
        if code != 200:
            raise http_error(req.full_url, code, body, headers)
        return contextlib.closing(io.BytesIO(json.dumps(body).encode()))

    def read(self):
        account = registry.load_index("anthropic")[0]
        return usage.read_account("anthropic", account, base.config())

    def row(self):
        account = registry.load_index("anthropic")[0]
        return status_view.build_rows([account], sched.Tree(), sched.Book(), {}, base.config(), time.time())[0]

    def test_a_403_keeps_anthropics_own_message_on_the_row_with_the_time_it_failed(self):
        self.answers = [(403, OAUTH_OFF, None)]
        before = time.time()
        out = self.read()
        reason = "Anthropic answered 403: OAuth authentication is currently not allowed for this organization."
        self.assertEqual((out["ok"], out["reason"]), (False, reason))
        row = self.row()
        self.assertEqual(row["read_error"], reason)
        self.assertGreaterEqual(row["read_failed_at"], round(before) - 1)

    def test_a_429_reads_as_rate_limited_with_the_providers_retry_time(self):
        self.answers = [(429, {}, {"Retry-After": "464"})]
        before = time.time()
        out = self.read()
        after = time.time()
        self.assertEqual(out["reason"], "Anthropic rate limited usage reads (429)")
        row = self.row()
        self.assertEqual(row["read_error"], "Anthropic rate limited usage reads (429)")
        self.assertTrue(before + 464 - 1 <= row["usage_retry_at"] <= after + 464 + 1, (before, row["usage_retry_at"], after))

    def test_a_refused_read_asks_the_profile_and_the_row_names_why_anthropic_refuses_the_account(self):
        """11-29: the profile answered 200 for 12 refused accounts and named the reason on each: past_due on 4,
        canceled on 5 and an unassigned Team seat on 3."""
        profile = lambda **org: {"account": {"email": "a@x"}, "organization": {"organization_type": "claude_max", **org}}
        cases = [({"subscription_status": "past_due"}, base.PLAN_UNPAID),
                 ({"organization_type": "claude_free", "subscription_status": "canceled"}, base.PLAN_CANCELED),
                 ({"organization_type": "claude_team", "subscription_status": "active", "seat_tier": "unassigned"}, base.PLAN_NO_SEAT),
                 ({"organization_type": "claude_team", "subscription_status": "active", "seat_tier": "team_tier_1"}, None)]
        for org, block in cases:
            with self.subTest(org=org):
                self.answers = [(403, OAUTH_OFF, None), (200, profile(**org), None)]
                self.read()
                self.assertEqual((self.answers, self.row()["plan_block"]), ([], block))
        self.answers = [(403, OAUTH_OFF, None), (200, profile(subscription_status="past_due"), None), (200, GOOD, None)]
        self.read()
        self.assertTrue(self.read()["ok"])
        row = self.row()
        self.assertEqual((row["plan_block"], row["plan_block_at"], row["pay_url"]), (None, None, None))
        pay = "https://claude.ai/settings/billing/11111111-2222-3333-4444-555555555555?action=pay_overdue_invoice"
        self.answers = [(403, OAUTH_OFF, None), (200, profile(subscription_status="past_due", payment_auth_hosted_invoice_url="https://other.example/pay"), None)]
        self.read()
        self.assertEqual((self.answers, self.row()["pay_url"]), ([], None))
        unpaid = profile(subscription_status="past_due", payment_auth_hosted_invoice_url=pay)
        self.answers = [(403, OAUTH_OFF, None), (200, unpaid, None)]
        before = time.time()
        self.read()
        row = self.row()
        self.assertEqual((row["plan_block"], row["pay_url"]), (base.PLAN_UNPAID, pay))
        self.assertGreaterEqual(row["plan_block_at"], round(before) - 1)
        first = base.read_index("anthropic")["accounts"][0]["subscription"]["at"]
        time.sleep(0.01)
        self.answers = [(429, {}, {"Retry-After": "3600"}), (200, unpaid, None)]
        self.read()
        self.assertEqual((self.answers, base.read_index("anthropic")["accounts"][0]["subscription"]["at"]), ([], first), "the time is when the state was first read")
        self.assertEqual(self.row()["plan_block"], base.PLAN_UNPAID)

    def test_a_click_on_a_row_the_profile_refuses_asks_the_profile_and_reads_usage_once_it_names_no_reason(self):
        """11-29 18:54: two clicks on claude-virev10 each got Anthropic's 403 on the usage read, and the third got
        the edge's 429 with Retry-After 3600."""
        profile = lambda **org: {"account": {"email": "a@x"}, "organization": {"organization_type": "claude_team", "subscription_status": "active", **org}}
        click = lambda: usage.read_account("anthropic", registry.load_index("anthropic")[0], base.config(), manual=True)
        self.answers = [(403, OAUTH_OFF, None), (200, profile(seat_tier="unassigned"), None)]
        self.read()
        with unittest.mock.patch.object(limit_resets, "save_from_usage") as saved:
            for _ in range(3):
                self.answers = [(200, profile(seat_tier="unassigned"), None)]
                out = click()
                self.assertEqual((self.answers, out["ok"], out["plan_block"], out["reason"]),
                                 ([], False, base.PLAN_NO_SEAT, "Anthropic refuses this account because it has no seat in its Team"))
            self.assertEqual(self.row()["plan_block"], base.PLAN_NO_SEAT)
            self.answers = [(500, {}, None), (403, OAUTH_OFF, None)]
            out = click()
            self.assertEqual((self.answers, out["reason"][:22], self.row()["plan_block"]), ([], "Anthropic answered 403", base.PLAN_NO_SEAT),
                             "a profile that does not answer sends the usage read and is not asked twice")
            self.answers = [(403, OAUTH_OFF, None), (200, profile(seat_tier="unassigned"), None)]
            self.read()
            self.assertEqual(self.answers, [], "the pool's own read asks usage first, as before")
            self.answers = [(200, profile(seat_tier="team_tier_1"), None), (200, GOOD, None)]
            out = click()
            self.assertEqual((self.answers, out["ok"], self.row()["plan_block"]), ([], True, None), "a seat given back reads usage on the same click")
            self.assertEqual(saved.call_count, 1)

    def test_a_click_on_a_member_whose_seat_is_back_reads_usage_and_frees_the_account_in_the_same_command(self):
        """11-30: seven Team members had no seat (seats moved by hand in the Team admin), each under a 24 h cooldown
        that every per-minute check renews. One click after the seat is back must leave the account serving."""
        from vend.pool import commands, limited
        profile = lambda seat: {"account": {"email": "a@x"}, "organization": {
            "organization_type": "claude_team", "subscription_status": "active", "seat_tier": seat}}
        self.answers = [(403, OAUTH_OFF, None), (200, profile("unassigned"), None)]
        self.read()
        with limited.pool_lock():
            state = registry.load_state()
            vending.HookWriter(state).set_cooldown("anthropic", "a", time.time() + 86400, base.OAUTH_OFF)
            base.save_json(base.STATE, state)
        self.assertEqual(usage.refused_by_org(["a"], time.time()), {"a"})
        self.assertEqual(self.row()["plan_block"], base.PLAN_NO_SEAT)
        # The click: profile (seat back), usage with its resets, then the check: profile again and one count_tokens probe.
        self.answers = [(200, profile("team_tier_1"), None), (200, GOOD, None), (200, profile("team_tier_1"), None), (200, {"input_tokens": 1}, None)]
        with unittest.mock.patch.object(limit_resets, "save_from_usage"), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(commands.cmd_refresh(["a@x", "--provider", "anthropic", "--json"]), 0)
        self.assertEqual(self.answers, [], "four requests, none left")
        prov = registry.load_state()["providers"]["anthropic"]
        self.assertEqual((prov["cooldowns"].get("a"), (prov.get("cooldown_reasons") or {}).get("a")), (None, None))
        self.assertEqual((usage.refused_by_org(["a"], time.time()), self.row()["plan_block"]), (set(), None))

    def test_a_profile_that_does_not_answer_or_has_another_shape_names_no_reason(self):
        for answer in ((500, {}, None), (200, {"organization": {"name": "x"}}, None), (200, [], None)):
            with self.subTest(answer=answer):
                self.answers = [(403, OAUTH_OFF, None), answer]
                self.read()
                row = self.row()
                self.assertEqual((row["plan_block"], row["read_error"][:22]), (None, "Anthropic answered 403"))

    def test_a_signed_out_read_asks_no_profile(self):
        self.answers = [(401, {}, None), (401, {}, None), (200, {"organization": {"organization_type": "claude_free", "subscription_status": "canceled"}}, None)]
        self.read()
        self.assertEqual((len(self.answers), self.row()["plan_block"]), (1, None))

    def test_a_401_on_the_token_and_on_its_refresh_reads_as_signed_out(self):
        self.answers = [(401, {}, None), (401, {}, None)]
        self.assertEqual(self.read()["reason"], "signed out: Anthropic refused the token (401)")
        self.assertEqual(self.row()["read_error"], "signed out: Anthropic refused the token (401)")

    def test_a_dead_grant_reads_as_signed_out_with_the_token_endpoints_code(self):
        def dead(a, cfg, refresh=True, rejected=None):
            raise base.GrantDead("invalid_grant: refresh token is dead (needs reauth)")
        with unittest.mock.patch.object(vending, "credential_for", dead):
            self.assertEqual(self.read()["reason"], "signed out: Anthropic refused the sign-in (invalid_grant)")

    def test_a_good_read_clears_the_last_failure(self):
        self.answers = [(403, OAUTH_OFF, None)]
        self.read()
        time.sleep(0.002)
        self.answers = [(200, GOOD, None)]
        self.assertTrue(self.read()["ok"])
        row = self.row()
        self.assertEqual((row["read_error"], row["read_failed_at"], row["usage_retry_at"]), (None, None, None))
        self.assertNotIn("lastReadError", base.read_index("anthropic")["accounts"][0])


class ResetCheckAnswer(unittest.TestCase):
    def check(self, code, body):
        with unittest.mock.patch.object(limit_resets, "anthropic_call", lambda url, token: (code, body)):
            with self.assertRaises(limit_resets.ResetError) as caught:
                limit_resets.read_grant_status("token")
        return str(caught.exception)

    def test_each_refusal_names_anthropics_code_and_message(self):
        self.assertEqual(self.check(429, None), "Anthropic rate limited the reset check (429)")
        self.assertEqual(self.check(401, None), "signed out: Anthropic refused the token (401)")
        self.assertEqual(self.check(403, OAUTH_OFF),
                         "Anthropic answered 403: OAuth authentication is currently not allowed for this organization.")
        self.assertEqual(self.check(500, None), "Anthropic answered 500")


if __name__ == "__main__":
    unittest.main()
