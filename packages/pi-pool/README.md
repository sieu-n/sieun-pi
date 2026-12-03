# pi-pool - account pooling for Prime Agent (pi)

Every pi session draws its Claude and Codex credentials from a pool of accounts that
pi-pool keeps itself, instead of one fixed login. You can move one session to a
different account while it runs, with no `/login` and no restart.

## Source and runtime state

This directory is the maintained pi-pool source, verified live on Prime Agent 0.9.5.
Python uses the macOS `/usr/bin/python3` standard library. The extension uses
Prime Agent's public types and its `@earendil-works/pi-tui` dependency.
No account store or credential is included here.

```text
checkout/packages/pi-pool/
  install.py               copies a commit into ~/.local/share/pi-pool (next section)
  vend.py                  entry point and command table; code root from realpath(__file__)
  pool/                    the code vend.py loads from its own real folder, one module per part
  bin/                     executable, relocatable Python wrappers
  test/                    the Python tests, and the TypeScript tests of the Pi side
  deploy/systemd/          pi-pool-hookd, pi-pool-serve and the sample timer

checkout/legacy/prime/pi-pool-extension/
  index.ts                 Prime's /account command, account line, login adoption (app/extension in a release)
  native/                  regression tests against a copied Prime Agent install

PI_POOL_DIR or ~/.config/pi-pool/
  config.json, state.json   configuration, pins and session records
  turns.json, turns.lock    the turn queue and its lock
  lock, pi-pool.log         lock and event log
  rotations/, fallback.json, backups/   private runtime data
```

`PI_POOL_DIR` selects state only. It never selects Python modules or executables.
The wrappers resolve symlinks before they locate source files. `vend.py` loads `pool/`
from the folder of its own real path, fresh for each load, so the current directory and
`sys.path` never select a module and two loads never share module state.
Both wrappers use `-B`, so normal commands do not write Python bytecode into source.

## Install, update and roll back

Prime never runs files from this checkout. `install.py` copies a commit into its own
folder and points the runtime links at it, so an edit here is not live until it is
committed and installed. On 2026-10-08 a half-done edit in the checkout broke every
session from 17:45 to 17:59, because the links pointed at source.

```sh
/usr/bin/python3 -B packages/pi-pool/install.py            # install HEAD
/usr/bin/python3 -B packages/pi-pool/install.py --ref <sha>  # install another commit
/usr/bin/python3 -B packages/pi-pool/install.py rollback     # back one release, or to the old links
/usr/bin/python3 -B packages/pi-pool/install.py status
```

On macOS the installer re-runs itself under `/opt/homebrew/bin/python3`, because launchd refuses the
Command Line Tools Python access to `~/Documents`, where the Mac checkout lives (prime-sync, 10-18 08:28Z).
The tests and the token hooks still run `/usr/bin/python3`, and they read only the release.

`install` takes these steps.

1. `git archive` exports the Python side of `packages/pi-pool` (`pool/`, `bin/`, `deploy/`,
   `test/`, `install.py`, `vend.py`, this README) and Prime's extension
   `legacy/prime/pi-pool-extension/index.ts` at the commit into a staging folder, with the
   extension at `app/extension/index.ts`. Uncommitted edits never ship.
2. The pool's Python tests run in that folder. A failure stops here and changes nothing.
3. The folder becomes `~/.local/share/pi-pool/releases/<id>`, read-only. The id is 12 hex
   digits of a hash over the object ids of the shipped paths, so installing the same code
   twice reuses it and a change to the Pi side alone needs no new release.
4. The runtime links point at `~/.local/share/pi-pool/current`. Then `current` flips to
   the new release in one rename, and the release it replaced becomes `previous`.
5. With `cc` on the machine, `bin/pi-pool-token.c` becomes `bin/pi-pool-token`, the C
   client of `pi-pool hookd`, and the Python hook moves to `bin/pi-pool-token.py`. With no
   `cc` the Python hook stays `bin/pi-pool-token` and the install output says so. On Linux
   the installer writes `pi-pool-hookd.service` to `~/.config/systemd/user/` and restarts it.
6. Both token hooks run through `~/.config/pi-pool/bin/pi-pool-token`. If either hook
   exits nonzero, hangs past 10 s or is missing, `current` and the links go back to where
   they were and the command exits 1. Only token lengths are read.

The first install saves the links it replaced in
`~/.local/share/pi-pool/links-before-install.json`. `rollback` with no `previous` puts
those links back and removes `current`.

The installer owns these links. It refuses to replace anything at these paths that is
not a link.

```text
~/.config/pi-pool/vend.py           -> ~/.local/share/pi-pool/current/vend.py
~/.config/pi-pool/app               -> ~/.local/share/pi-pool/current/app
~/.config/pi-pool/bin               -> ~/.local/share/pi-pool/current/bin
~/.local/bin/pi-pool                -> ~/.local/share/pi-pool/current/bin/pi-pool
~/.prime/agent/extensions/pi-pool   -> ~/.local/share/pi-pool/current/app/extension
```

Prime's `models.json` names `~/.config/pi-pool/bin/pi-pool-token`, so it follows
`current` with no edit. `pi-pool enable` writes that same link path when it exists.
State stays where it is: `state.json`, `pi-pool.log`, `config.json`, `fallback.json`,
`rotations/`, `backups/`, `limited-spool/` and `accounts/` under `~/.config/pi-pool`. The installer keeps the 10 newest releases plus `current` and `previous`.
A running session keeps the extension code it loaded, from its own release, until it
is rebuilt; a new session loads `current`.

For a custom state directory, pass the same `PI_POOL_DIR` to the CLI and Prime Agent.
The CLI rejects state roots inside the code directory.

## The resident hook server

On us-metal02 on 10-18 Prime ran the token hook 16 times a second at 0.2 CPU s each, and
0.11 s of that was Python start-up. `pi-pool hookd` (`pool/hookd.py`, unit
`pi-pool-hookd.service`) loads vend.py and the pool once and listens on
`<pool dir>/hook.sock`, mode 0600. It forks one child per request, and the child runs the
same hook or CLI code with the client's argv, environment, cwd and parent pid, so every
pool decision is the same code as before.

The C hook client sends its fds 0, 1 and 2 with the request, so the token, and the output of
the /account extension's `--cli` calls, go straight to the caller's pipe. It runs the Python
hook itself for `--status`, `--cli token`, `--cli watch`, other arguments and a terminal, when
the socket does not answer, and when hookd answers `F`. A `--cli admit --wait` blocks in its
hookd child, and its default `--pid` is the client's parent, as on the Python path. Once the whole
request is sent it never runs the Python hook, so one request never vends twice. A
SIGTERM to the client, or a client that goes away, reaches the run as a SIGTERM, which
logs `hook_killed` and `hook_no_token` `interrupted` as before.

hookd answers `F` when the script is not in the release it loaded or when the client's
`HOME`, `USER`, `PI_POOL_DIR`, `PI_POOL_SECRETS` or `PYTHON*` variables differ from its
own. When `current` names another release it answers `F` and exits, and systemd starts it
on the new code. `pi-pool serve` hands its runs to hookd in pipe mode, which answers one
JSON line with the code, stdout and stderr. The protocol is in `pool/hookd.py`, and
`test/test_hookd.py` covers it.

## One pool for two machines

One machine holds every account and does every OAuth refresh; since 2026-10-18 that is
us-metal02. Another machine (the Mac) has no accounts. Two copies of one refresh token
would make each other invalid, so a client never gets one.

The holder runs `pi-pool serve` as a systemd user unit (`deploy/systemd/pi-pool-serve.service`)
and the usage sampler as the Komodo Procedure `m02-pi-pool-sample`, the job service
`pi-pool-sample` of auto-sns-agent `apps/infra/box/compose.sieun-pi.yml`. `serve` listens on the address in `serve.json`, the holder's
tailnet IP, and answers only requests that carry the secret from that file. The client
keeps the same secret and the holder's URL in `remote.json`. Both files are mode 0600 in
the pool folder.

With `remote.json` in place, `pi-pool-token` and every account command (`who`, `ls`,
`limited`, `refused`, `model`, `use`, `switch`, `status`, `refresh`, `rm` and the rest) go
to the holder, which runs them for the asking session's key. Turn slots (`admit`,
`release`, `owner-turn`, `queue`, `priority`) and `adopt-logins`, `config`, `set` and `log`
run on the asking machine, so each machine keeps its own slot count. `login` runs where
its browser is and files the login with the holder (`file-login`, the credential on the
request body's stdin, never in argv). `watch` runs only on the holder.

When a client gets no token, its hook logs one `hook_no_token` line with the
reason. The reason is `remote_unreachable`, `remote_timeout` (no answer in 9 s), `remote_refused` or the holder's own reason,
such as `no_account` or `slot_wait`. `pool/remote.py` has the code, and
`test/test_remote.py` covers it.

## The account store

The holder keeps its accounts in `~/.config/pi-pool/accounts` (mode 0700). Nothing else
reads or writes it.

| file | use |
|---|---|
| `anthropic.json`, `openai-codex.json` | The index per provider, `{"version": 1, "accounts": [...]}`: id, label, email, tier, `oauthAccount` (Claude), usage `windows`, `lastUsageAt`, `lastProbeAt`, `usageRetryAt` and `needsReauth` |
| `anthropic.lock`, `openai-codex.lock` | The flock of each index. Every index write and every refresh of that provider's credentials takes it |
| macOS Keychain | A Claude credential (`{"claudeAiOauth": {...}}`) is the item `pi-pool.anthropic.<account id>`, written through `/usr/bin/security` with `USER` as the Keychain account |
| `secrets/<service>` | The same item on a host without `/usr/bin/security` (Linux), or with `PI_POOL_SECRETS=file`: one 0600 file per service name in a 0700 folder (`test/test_linux_host.py`) |
| `openai-codex/<account id>.json` | A Codex credential, the Codex CLI's `auth.json` shape, mode 0600 |

A missing index is an empty pool; an index of another shape makes every command fail with
`<file> unreadable`. A dead refresh token sets `needsReauth`, and the account shows Sign in
again. Claude's token endpoint says `invalid_grant`. Codex's says 401 or names
`refresh_token_expired`, `refresh_token_reused`, `refresh_token_invalidated` or `invalid_grant`,
the Codex CLI's own rule. A revoked grant can leave an access token that still looks live, so
a usage read that answers 401 refreshes the token at once, and a dead grant then sets
`needsReauth` on that read. On a switch or a fresh rotation,
pi-pool also sends one free `/v1/messages/count_tokens` request. A 401 or a 403 such as
`oauth_not_allowed_for_organization` puts the account on a `refused_cooldown_sec`
cooldown (24 hours by default).

Refresh requests use `https://platform.claude.com/v1/oauth/token` and
`https://auth.openai.com/oauth/token`. They require network access and valid grants.
The pool returns only access tokens to Prime. Rotation journals and legacy
`fallback.json` can contain refresh tokens, so the state directory is private too.
Neither those files nor the credential stores belong in Git.

## Switch the account for this session

In the TUI:

    /account

It lists accounts with usage and flags, plus an Auto row. Codex rows also show their plan.
Picking an account selects Manual mode for the session tree, including its subagents.
Off accounts remain selectable. The footer shows Auto or Manual and the chosen account.
The next request uses only the Manual account, subject to provider limits and admission slots.
If that account fails, the session reports the error or waits on that account without switching.
Normal requests recheck a Manual account blocked by a provider refusal, including an Off account.
Only a successful provider response clears that refusal. A timeout or transient error leaves it in place.
Terms checks use inference because token counts do not enforce those terms.
Choose Auto to clear the session pin. A global pool pin remains a separate all-session override.

From a shell inside the session:

    pi-pool use claude1@example.test      # pin this session tree
    pi-pool use --follow                 # drop the pin, follow the pool again
    pi-pool priority high                # this tree's class: high, normal or low
    pi-pool who                          # what this session resolves to now
    pi-pool ls                           # the rows /account renders

`use` writes an intent, nothing else. No request is made and no credential is read
until the session's next provider request runs the hook.

## Commands

    pi-pool                       one card per account: usage bars, sessions, score, waiters; switches today
    pi-pool status --provider openai-codex
    pi-pool watch [sec]           the same cards full screen, redrawn every sec seconds (default 5)
    pi-pool use <email|id> [--follow] [--provider p] [--session id] [--new-session]
                                  --new-session pins a session created a moment ago (full uuid) before its first request
    pi-pool priority high|normal|low [--session id] [--provider p]
                                  the tree's class; a full uuid with no record yet creates one
    pi-pool who [--json] [--session id]
    pi-pool ls [--json] [--provider p] [--session id]
    pi-pool pin <email>           force EVERY session onto one account
    pi-pool unpin
    pi-pool switch [--session id] this session's next request moves to the best account that takes it now
    pi-pool enable anthropic|openai-codex   point that provider in models.json at the pool hook
    pi-pool adopt-logins          move a stored /login that would bypass the pool into fallback.json
    pi-pool refresh [<email|id> ...] [--provider p] [--json | --stream]
                                  read usage now for every account, or the named ones (needs --provider)
    pi-pool sample                read each account whose usage figure is due (the holder's timer, every minute)
    pi-pool off <email|id> [--provider <p>]   exclude from Auto; still selectable in Manual
    pi-pool on <email|id> [--provider <p>]    let the pool pick it again
    pi-pool rm <email|id> [--provider <p>]    delete credentials; Manual selections report the missing account
    pi-pool login [<email|id>] [--provider <p>] [--timeout <sec>] [--off]
                                  add an account or sign one in again (Claude: by organization, see below)
                                  for a browser: stdout is JSON lines ({"event":"url"} with the link and the
                                  Codex device code, {"event":"retry"}, one {"event":"done","ok":...}); stdin takes
                                  one pasted Claude code per line, and closing stdin cancels
    pi-pool resets [<email|id> ...] [--json]   read each Claude account's banked usage-limit resets (spends nothing)
    pi-pool reset <email|id> [--grant <id>] [--json]   spend one banked reset
    pi-pool probe [--force]       check every Claude account for an API refusal (no token refresh)
    pi-pool limited --until <epoch sec> [--provider p] [--session id]
                                  the provider answered 429 for this session's account; prints the next
                                  account, or null and retry_at, the session's own slot time
    pi-pool refused <error text> [--provider p] [--session id]
                                  an account-level refusal (terms, OAuth off) cools this session's account down; prints the next account or null
    pi-pool token <email|id> [--provider p] | <reader>
                                  the account's access token, to a pipe only (a terminal gets an error),
                                  refreshed under the index lock as the hook does; it records no vend,
                                  logs `token_read`, and only the holder runs it (`serve` refuses it)
    pi-pool log [n]               last n pool events
    pi-pool config / set <k> <v>

`--session` takes a session uuid, a uuid prefix, or the short active id.

## Sign in

`pi-pool login` signs in with each provider's own OAuth client, the one Claude Code and the
Codex CLI use, so the grants refresh like theirs.

- Claude uses PKCE, and the initiating process keeps the pending state and verifier.
- The first `url` event has a browser approval URL with a localhost callback and a `manual_url` for Anthropic's code page.
- A browser on the same device can finish through the localhost callback.
- A browser on another device can finish by pasting its full callback URL into the waiting sign-in, even when localhost does not open there.
- The manual code page also accepts its `code#state` on stdin.
- A rejected paste leaves the same approval URL available for correction.
- The grant's plan comes from `GET /api/oauth/profile`.
- Codex uses the device-code flow: the `url` event carries `https://auth.openai.com/codex/device`
  and the code to enter.

The login is then filed by the holder (`pool/signin.py` `file_login`): its credential under
the account it belongs to, its record in the index, its `pi-pool limited` record and any
`needs terms` or `token rejected (401)` cooldown dropped, and its usage read once.
`pi-pool login --off` records Off before publishing the account in the index, so Auto never
sees an eligible account during insertion. Signing in an existing Off account keeps it Off.
The chat's existing `POST /api/accounts/login` accepts `off: true` for the same reserved-add flow.

## One login in two organizations

One Claude login can hold several organizations, for example a personal Max plan and a
team seat on the same email. So pi-pool keys a Claude account by the pair (account uuid,
organization uuid):

1. A record of the same pair is signed in again in place. A record with no organization
   on file matches by account uuid alone.
2. A new pair becomes a new record. The first organization of a login keeps the account
   uuid as its id; another gets uuid5(`ORG_ID_NAMESPACE`, `<account>:<org>`), with its own
   credential, usage, limits and cooldowns.
3. With an account named (`pi-pool login <id>`), a login of any other pair is refused and
   nothing is written.

Rows carry `label`: the email, or `email (organization)` when two accounts share the email
(`personal` for the organization Anthropic makes per login). Every command takes an id, a
label, a unique id prefix, or an email only one account has; a shared email exits with the
labels to choose from.

`ls --json` names the pool `pin`, the tree's `selection`, `priority` and the `wait` its next request gets (`{account, slot_at}`
or null, never a stale record on file; `who --json` carries the same `wait` per provider and `priority` at the top).
Both commands report `selection` as `{"mode":"auto"}` or `{"mode":"manual","account_id":"..."}`
per provider. Manual selection remains visible even when the selected account cannot serve. Its
rows carry `usable` (Auto admission eligibility), `serves` (Auto sticky eligibility),
`score` (null when it cannot take the tree), `slot_cap`, `admitted_recently`, `waiting` (the other trees whose wait
names the account), and
what `status` draws: `tier` (`max 20x`, `pro`), `windows`
(one entry per usage window in display order, each with `kind` session, weekly or model,
`label`, live `pct`, `resets_at` in epoch seconds or null, `window_sec`, `sampled_at`),
`usage_at` and `usage_age_sec`, `sessions` (vends in the last hour), `cooldown_until`
and `cooldown_reason` for a refused account, and `limited_until` for an account with a 429 on file.

`refresh` reads usage now for every account, or the named ones (`pool/usage.py`), four
at a time, and saves each result under the index lock. It skips no account for having
been read recently, but it waits out a rate limit the usage endpoint set and reports it
with the time of the next read. It writes only usage figures and moves no session or pin.
Claude usage comes from `GET https://api.anthropic.com/api/oauth/usage?at_wall=1&skip_spend=1`,
Codex usage from `GET https://chatgpt.com/backend-api/wham/usage`. A team seat's Claude body
has a 5h window and no weekly one; its 5h and per-model windows land as they are.

`sample` runs every minute on the holder (Komodo Procedure `m02-pi-pool-sample`). It reads each account
whose figure is older than its interval: 15 minutes scaled by the headroom of its fullest
window, never under 90 seconds, and 15 minutes once a window is full. An account that
needs a sign-in is skipped. The hook also starts a detached `refresh` of an account whose
5h sample is older than 20 minutes when it would otherwise take a tree, and logs
`usage_read`. On 2026-10-13 nothing read the Virev seat for 31.6 h, its old sample read as
0%, and it took 9 trees from 22:40 to 22:56 KST before Anthropic refused it at 23:04 until 03:40.

`--stream` prints one JSON line per event while the reads run: `accounts` (the list),
`reading`, `read` with `ok` and `usage_at` or `reason` and `retry_at` (epoch seconds),
`error`, and a final `end`. Every line carries `provider`, and `reading` and `read` carry
`email` and `label`. A read still running after 180 s is reported as not finished. `--json` prints one
report at the end.

## Banked resets

Anthropic gives some Claude accounts banked usage-limit resets (program `cedar_ember`,
for example "Claude Opus 5.5 launch: one usage-limit reset for Pro and Max"). The contract
comes from the CLIProxyAPI Management Center (`src/services/api/claudeResetGrants.ts`,
`resetGrantOperations.ts`) and was checked against live accounts.

- `resets` calls `GET /api/oauth/usage?cedar_ember=1&skip_spend=1` as each account and saves
  the parsed `cedar_ember` block in `resets.json`; `ls --json` shows it as `resets` on Claude
  rows. One grant that does not parse rejects the account's whole block. A failed read keeps
  the last good grants and adds `error`.
- Anthropic decides eligibility by client. The calls send Claude Code's own User-Agent with
  the installed version (`claude-cli/2.1.289 (external, cli)`); pi-pool's plain User-Agent
  makes every account read as ineligible with reason `surface`.
- `reset` reads the organization (`GET /api/oauth/profile`) and the grants, and sends nothing
  when a grant cannot be spent (paused, not usable now, none left, needs the account to be
  limited, not started, expired, cooldown). Otherwise it writes the claim, with a new
  `request_id`, to `reset-claims.json` before it calls
  `POST /api/organizations/<org>/reset_rate_limits` with `{program, grant_id, request_id}`.
  The answer is one of `reset`, `already_used`, `not_limited`, `cooldown`, `ineligible`,
  `unavailable`; 429 and 401/403 mean nothing was spent.
- No answer (timeout, network) leaves the claim open. Running `reset` again within 10 minutes
  resends the same `request_id`, which Anthropic counts once. A refusal on such a retry does
  not settle the claim, because the first POST may have spent the reset. After 10 minutes the
  next `reset` compares the grant's `resets_left` with the count before the claim, and records
  whether the reset was spent.
- `reset.lock` allows one claim at a time on this Mac. Exit codes: 0 reset, 1 not reset or
  blocked, 3 unknown outcome.

## Which account a request gets

The pool keys by session tree (next sections), and the hook asks the scheduler on every
request. Its answer is one of three: stay on the tree's account, admit the tree to an
account, or wait for a slot. `decide` in `pool/sched.py` holds the rules, first match wins.

```mermaid
flowchart TD
  R[request of a tree] --> M{Manual selection?}
  M -- yes --> P[Consider only the selected account, including Off]
  P --> A[Stay, admit, wait, or report that account error]
  M -- no --> E[Exclude every Off account]
  E --> S{own eligible account still serves?}
  S -- yes --> STAY[stay]
  S -- no --> B{move budget left, or a high tree that must move?}
  B -- yes --> C{an eligible account under the admit cap with a free slot?}
  B -- no --> W
  C -- yes --> A2[admit to the best score]
  C -- no --> W[wait for a cell on the account that frees first]
```

| # | rule | effect |
|---|---|---|
| R1 stay | the tree's own eligible account still serves: no 429 on file, every counting window under 100%, credential ok | Auto stays, warm or cold, unless a higher Codex plan is available. Manual considers only its selected account. |
| R2 admit cap | an account takes a tree that is not on it only under `admit_5h_max_pct` (100, the vendor limit) of its 5h window and under `seven_day_max_pct` (98) of its week and its Fable cap, and only on a 5h sample under 20 minutes old | holds for Auto new trees, moves after a 429 and `pi-pool switch`; explicit Manual pins use remaining provider quota. An account whose last read is 99% still takes a tree, and one at 100% or with a 429 `until` on file does not. The owner asked for it on 2026-10-19 ("Yes, take jobs until near the real limit") after a cap of 70% with a projection to the next read held 3 of 6 working accounts at 41 to 63% in a shortage. R4 still spaces the trees an account takes. An account with an older sample is `unsampled`: the hook starts a background `pi-pool refresh` of it, and a tree that waits for it asks again after 180 s |
| R3 score | among the accounts that pass R2, the highest weekly pace x 5h headroom / load | weekly pace is `(98 - week%) / hours to the weekly reset`, so a week that resets soon with budget left is spent first. Headroom is `(cap - 5h%) / cap`, where cap is the tree's R2 or R7 5h cap. Load is `(trees vended in the last hour + 1) / tier units` |
| R4 slots | an account admits one tree per `admit_slot_sec / slot_cap` seconds, where `slot_cap` is `admit_per_unit` x tier units (max 20x 4, max 5x and team 1, pro 0.5, at least 1) | a full account is skipped. The admission is written under the pool flock in the same decision, so trees that leave together see each other |
| R5 wait | no account has a cell for this tree now, whether R4 has none free or no account passes R2 | the tree gets its own `slot_at` on the account that frees first: that account's first free R4 cell at or after it passes R2 again, which is now, its real 5h or weekly reset, or the `until` of a 429 on file. Cells go out by priority, then by wait start, and owner turns wait like any other. A tree that takes a cell a lower-ranked tree waits for moves that tree at once to the first cell its rank opens (`rebook_displaced`), and the move cascades down the line. When its own account frees as early as any other, the tree waits on its own account, so it keeps its prompt cache |
| R6 move budget | the tree moved `max_moves_per_day[priority]` times in 24 h (high 6, normal 3, low 1) | it waits for its own account while that account takes it within `budget_wait_max_sec` (3600) of the start of its wait, and asks again by then; past that it moves anyway, at R4 slot pace, and logs `why: budget_overrun`. A high tree is refused only an optional move (`pi-pool switch`) |
| R7 priority | low Auto trees enter only under `low_admit_5h_max_pct` (50) | high trees rank first for slots. When one account is left, the last slot of each `admit_slot_sec` window is for high trees |

A tree that waits gets its own account from the hook while the provider refuses that
account, so the request comes back as a 429 that writes no cache. `pi-pool limited` then
prints `retry_at`, the tree's slot, and the extension sets the message's `retryAfterMs` to
it, in one sleep. Prime 0.9.8's wait-for-usage reads `retryAfterMs` from the
message's `provider_stream_failure` diagnostic first and sleeps exactly that long, bounded
by `retry.provider.waitForUsage.maxWaitMs` and `maxAttempts`. When the tree's own account
serves again before its slot, the hook gives no token, and the extension turns that hook
failure into the same wait.

A pi-durable thread's tree (`pi-durable:<thread id>`) never gets its refused account. Its provider retries a 429 on
pi-durable's backoff, which asks again each minute and not at the slot, so the hook answers it exit 75 with the slot
time, which the provider stores as a sleep until then. On 10-29 pi-durable:72ba1ed2 took a claude8 token at each ask from
07:59Z to 10:12Z, and 136 of its requests came back 429.

A slot holds one tree. A tree that ranks ahead (higher priority, or the same priority and an
earlier wait start) may take a slot a later tree was promised; that tree finds its slot taken
when it wakes and is given the next one. A tree that comes back after its slot's cell passed
asks for the current cell like any other tree, in that same order, so it never takes a cell a
tree ahead of it holds. On 10-22 01a15c6c came back at 15:30:00Z for its 15:28:00Z cell on
claude19, took the 15:30:00Z cell that 01a15984 (waiting since 15:23Z) held, and 01a15984
lost two cells before it got in at 15:32:03Z. So a reset admits the waiting trees at slot pace,
high trees first. On 2026-10-12 15:30, 25 vends landed on claude7 in 4 seconds; at the
2026-10-10 21:00 reset 26 trees landed on claude9 in 2 seconds.

A usage read that lands (`pi-pool refresh`, which the hook starts for an account with a
stale 5h figure, and the minute `pi-pool sample`) can show room the waiting trees did not
know of when they took their slots. The read then books that account's cells for the trees
in line, first in line first, for each tree whose next request would get an earlier cell
there, and `pi-pool wake-slot --each` wakes each booked tree (`vending.book_line`). Before
this, the first tree that asked took those cells: at 08:32:28Z on 11-03 01a1a06a, waiting
since 08:27:18Z, started a read of claude-virev4 and entered it a second later, while six
trees of its priority waiting since 08:23:29Z to 08:27:16Z slept 10 to 15 min more.

A cell also opens when the tree that held it enters another account or waits for a later cell,
or drops a class. The pool books that cell at once for the first tree in line whose next request
would take it, whatever account that tree waits for, and the cell that tree held opens the same
way (`vending.refill`). Until 12-03 the opened cell went to whichever tree asked first, since a
wake reaches no pi-durable tree: at 00:28:00Z on 12-03 pi-durable:27d3518a took a claude-virev4
cell while 35 trees of its priority that waited since before it waited 10 to 22 min more.

A tree that asks no more within `WAIT_STALE_SEC` (15 min) of its slot gives up its cell, so
the cell holds no one, but it keeps its wait start for `PLACE_KEEP_SEC` (3 h) after the slot.
When it asks again it ranks where it ranked before. A run cut while it waits comes back when
the chat service resumes it, and a woken run can sit in the turn queue, so on 10-21 and 10-22
40 trees asked again over 15 min after their slot, 39 of them within 124 min. Until 10-22 the
wait went with the cell, and such a tree started over behind every tree that began waiting
after it. 25 of the 38 parks that stayed parked over 10 min after a later tree of their class
got an account had lost their place this way, and they held 85% of those minutes.

When every account is out, each tree waits for its own cell at the real reset of the
account that frees first. Accounts that reset minutes apart each take the trees booked on
them at R4's pace, and a tree that would wait longer on the first account books a cell on
the next one. From 2026-10-18 to 2026-10-21 a random 0 to 120 min draw spread these trees
out instead. On 10-20 and 10-21 it parked trees 82 min at the median and 2.9 h at p90, and
a tree kept sleeping a median 31 min after another tree had got an account. CI's alert
triage jobs waited 73 to 122 min for their first token behind it. The draw replaced 30-second
cells on the one account left, where a tree that a higher one displaced woke every 30 s: on
2026-10-18 08:11-08:35Z 33 trees waited so, one tree took about 20 429s in 3 minutes, and
the pool flock gave 1,875 `vend_lock_busy` lines. A tree that waits for a reset now sleeps
until its cell, so it asks before the reset only on a restart.
`test/test_scheduler.py` `R5DepletedPool` drives 100 waiting trees against 8 accounts that
reset 3 minutes apart: each tree's slot is at or after its account's reset and no later
than its place in that account's cells, each tree enters on its first wake, and no account
takes a tree before its reset or more per `admit_slot_sec` than R4 allows. A second drive
has accounts that revive 2 minutes apart and run dry again: every tree gets a token, no
account takes more than 3 trees in the minute after it revives, and none runs out within a
minute of its revival.

A Manual selection pins the session tree to one account until `pi-pool use --follow`
returns it to Auto. The pin survives restarts, quiet sessions, model changes and retry paths.
The scheduler never falls back to another account when a Manual account fails, runs out,
or is removed. A failure reports that account's error; an admission wait stays on that account.
Manual selection bypasses Auto's admission cutoffs, as approved
by the owner on 2026-10-19. Actual provider quota exhaustion, reported rate limits,
authentication failures, model rules and admission slots still apply.

An Off account stays listed with `disabled: true` but is excluded from every Auto choice,
including a previous sticky account and credential fallback. A deliberate Manual choice may
use it. Turning an account Off does not remove Manual pins or its health state.
Session Manual pins take precedence over a global pool pin. `pi-pool switch` refuses a Manual
selection until its binding is cleared.

Every vend that changes a tree's account logs one `vend` line with `reason` (`new`,
`switch`, `back`, `session_pin`, `pool_pin`, `upgrade`) and the `previous` account, and one `switch`
line with `why` (the old account's reason, `asked`, `waiting`, `plan`, `pin` or
`credential`) and the top `scores`. A new wait logs one `wait` line with the slot.
Every refused request logs one `parked` line with `at` in epoch seconds, the slot, `since`,
the wait start R5 ranks the tree by, and `room`, the accounts R1 to R7 would let the tree enter now but for a cell (R4), so a tree
held by its move budget (R6) logs no room, and the first request
that gets an account after a wait logs one `unparked` line. The Whole system duty reads
these (legacy/prime/user-history/scripts/duties/whole-system.ts `readPoolLog`).
`pi-pool status` counts today's `switch` lines per provider.

Removed on 2026-10-12: the hop onto a depleted account when nothing was usable (on
2026-10-12 15:01-15:04 it moved 18 trees 85 times in 4 minutes, each onto an account that
answered 429 a minute later), the random runway-cubed pick, `use --force`, and a pin pulling
its tree back the moment its account reset. The replay of a day of real requests through the
old resolver and this one is in the pool-scheduler session folder (`replay.md`).
`test/test_scheduler.py` holds one or more tests per rule, and
`test/mutation_check.py` takes each rule out of a copy of the code and fails when no test
in that file notices.

The Fable cap only counts for a tree that runs Fable: the `/account` extension records each
session's model (`pi-pool model`) at session start and on every model change, and a tree
with no Fable model ignores the cap. A tree with no recorded model keeps it. A cooldown
comes from a refusal probe (see the dependency section).

The codex plan upgrade exists because a tree otherwise moves only when its account
cannot serve. A free codex account taken while the paid one was depleted would hold the
tree after the paid window resets, and the API refuses several models on a free plan
with a 400 "not supported when using Codex with a ChatGPT account". The upgrade admits
the tree to an account on a higher plan (reason `upgrade`), and a higher plan ranks first
for every admission. Anthropic accounts carry no plan, so it never fires there.

An account that does not serve the tree's model is out for that tree, as an account that
needs a new login is (reason `model-unsupported`). Each codex usage read also reads the
models Codex lists for the account (`/backend-api/codex/models`) into its index record, and
`pi-pool refused` records the model of a "not supported when using Codex with a ChatGPT
account" 400 against the account while the account keeps its plan. The tree then waits
for an account that serves its model, and when no account can, the token hook fails once
with an error that names each account's reason. On 10-28 from 06:03Z to 06:41Z the free
account ungsugoe5 took two gpt-6-astra trees while the pro account was full, and every
turn failed in about 2 s.

A pi-durable thread has no `/account` extension, so its provider names each request's model
to the hook in `PI_POOL_MODEL`, and the hook files it as `pi-pool model` would. The
`no_model_room` setting decides what such a tree does when no account with room serves its
model, and the owner picks it in sw factory's Settings pane (`pi-pool set no_model_room
<value> --by "the Settings pane"`).

1. `wait`, the default, keeps the slot wait on the first account that serves the model.
2. `switch` vends the account with room, prints its models on stderr as `pi-pool-token:
   models: [...]`, and the provider runs that request on the first of them it knows.
3. `fail` gives no token, prints `pi-pool-token: final: <reason>` on stderr after `no token
   (no_model_room)`, and the provider ends the turn with that reason.

Prime trees keep Prime's own `retry.provider.waitForUsage`. Codex reports its model refusal
with no status line, so the providers send any error with that text to `pi-pool refused`.
From 10-30 22:32Z to 11-01 12:00Z pi-durable:4a871e83 on gpt-6.1-sol took ungsugoe5, and
each turn failed in about 1 s with no refusal on file.

## Auto retries can rotate accounts

Manual mode keeps the original provider failure and diagnostics. It never rewrites a
429, refusal or token-hook failure to retry on another identity. The following rotation
rules apply only to Auto.

A token-hook failure with a scheduled wait for the selected Manual account waits until
that slot and retries the same account. The message names the account and slot time.
An authentication error or a wait for a different account remains a failure, with the
pool's error included, so a stale wait cannot hide a blocked Manual selection.

Usage figures come from samples that can be 15 minutes old, so the provider's
own 429 is the first sign that an account is used up. The extension handles it on
`message_end`:

1. An assistant error with status 429 on a pooled provider runs
   `pi-pool limited --provider <p> --until <now + retryAfterMs>` (5 minutes when the
   provider sent no reset).
2. `limited` finds the account the session tree last vended, writes
   `providers.<p>.limits.<account> = {until, at, session}` to `state.json` under the flock,
   runs the scheduler for the tree's retry, holds what it decides (a slot now, or the
   tree's wait), logs a `limited` line, and prints `{"account", "until", "next", "retry_at"}`.
3. When `next` names an account, the extension returns the message without `retryAfterMs`
   and without the "Try again in" phrase. Prime's usage wait then pings after about one
   second instead of sleeping until the reset, and that ping's hook call vends `next`.
4. When `next` is null, `retry_at` is the tree's own slot. The extension
   sets the message's `retryAfterMs` to `retry_at - now`, with a matching "Try again in N
   minutes" text, so Prime sleeps once until then and not until the provider's reset, and
   then continues the turn itself. On 2026-10-18 at 08:32:37Z a 15-minute cap made a Mac
   session that waited 23 minutes write its error line twice. On 2026-10-12 15:04 a tree slept 1 h 45 min for claude10's reset while claude7
   came back at 15:30.

When the pool flock stays busy past `STATE_LOCK_TIMEOUT` (2.5 s), `limited` writes the report
as one file in `limited-spool/` without the lock and logs `limited_spooled`. On 10-19 35 of
1,927 anthropic 429s on us-metal02 met that busy flock, and each session slept until the
vendor reset, 72 to 250 minutes. The file names the provider, the account, the session, the
tree, the vendor reset, the time and the wait the answer promised. `limited` then answers from
`state.json` with the spool applied on top, so the extension rewrites the 429 the same way.
`who`, `ls`, `status` and the hook's lock-busy path read the same overlay, so the hook does not
hand the spooled account back to the tree. The next process that takes the pool flock (a vend,
`limited`, `refused`, `model`, `probe`, `use` and the rest, through `limited.pool_lock`)
applies each file to `state.json` before anything else, logs the `limited` line with
`spool` set to the file's id, and removes the file. The ids it applied go into `state.json` in
the same write, so a crash before the removal never applies a file twice. Only when the spool
write fails too (`limited_spool_failed`) does `limited` exit 1. An Auto session then drops the
vendor reset and Prime's own backoff reports the 429 again; a Manual session keeps the reset.
`test/test_extension_limited.py` covers each path with the pool flock held.

The limit lives in `state.json`, so a restarted worker or daemon still skips the account.
The hook prunes it when it expires. A successful `pi-pool login` for the account drops it,
since the 429 belonged to the replaced credential. `legacy/prime/pi-pool-extension/native/swap.mjs` runs this against a copied
Prime install: request 1 gets a 429 on one Codex account, request 2 of the same turn uses
the other one, and a restarted Prime process goes straight to the other account. With
`FIXTURE_FAILURE=all` every account answers 429 until its own reset; the same turn sleeps
until the first account frees and finishes there with no manual continue.

## An account-level refusal moves the session the same way

Some errors fail every request on one account whatever the prompt. Prime treats a 400 or
403 as permanent, so without the pool the turn ends there. On 2026-10-08 a newly added
Claude account answered every turn for 3 minutes with a 400: "We've updated our Consumer
Terms and Privacy Policy. You'll need to accept them in claude.ai". The extension handles
these on `message_end` too:

1. An assistant error with status 400 or 403 on a pooled provider runs
   `pi-pool refused --provider <p> <error text>`.
2. `refused` reads the text (`account_refusal`). Terms not accepted is `needs terms`; OAuth
   turned off for the organization is `oauth not allowed for organization`. Any other text
   prints `{"reason": null}` and changes nothing.
3. For a refusal it cools the account the tree last vended down for `refused_cooldown_sec`,
   with the reason in `cooldown_reasons`, logs a `refused` line, and prints
   `{"account", "reason", "next"}`.
4. When `next` names an account, the extension marks the failure a rate limit, so Prime's
   usage wait retries in about a second and that retry's hook call vends `next`. When it is
   null, the failure becomes a rate limit that waits until `retry_at`, the session's slot.

Settings > Accounts shows a `needs terms` account as "Needs terms". To bring it back, sign
in to claude.ai as that account, accept the terms, then choose Check again (`pi-pool probe
--force`, which sends that account a one-token message) or sign it in again (`pi-pool
login`). `FIXTURE_FAILURE=terms node legacy/prime/pi-pool-extension/native/swap.mjs` runs this against a copied Prime
install, and with `FIXTURE_EXPECT=baseline` it shows the turn failing without the extension.

## A pin covers the whole session tree

The pool keys by the ROOT session uuid, taken from the daemon worker descriptor
(`daemon-workers/<daemonId>/<workerId>.json` -> `rootSessionId`). One worker process
serves one root session and every `rlm()` subagent under it, so a pin set anywhere in
a tree covers the whole tree.

The short active session id is NOT stable: resuming a session in a new worker gives it
a new one (verified 2026-09-06). It is stored for display and for `--session <short id>`
lookups, never as the key.

## openai-codex

    pi-pool enable openai-codex

writes the provider entry into `~/.prime/agent/models.json`. The entry needs `baseUrl`.
A provider entry with only `apiKey` fails `validateConfig` and takes every model down,
not just codex.

Codex credentials live in `~/.config/pi-pool/accounts/openai-codex/<account id>.json`. A
rotation takes the Codex index lock and is journalled before the write.

## Why the pool vends access tokens, never refresh tokens

pi and Claude Code use the same OAuth client
(`9d1c250a-e61b-44d9-88ed-5944d1962f5e`), so a pooled grant works in pi unchanged. But Anthropic rotates the refresh token on every refresh, so two independent
refreshers on one grant family kill each other: whoever refreshes second gets
`invalid_grant`.

So pi is never given a refresh token. The hook vends a short-lived access token, and any
rotation happens inside the pool's own store under its index lock.

This works because pi sniffs the key string, not the credential type
(`isOAuthToken = apiKey.includes("sk-ant-oat")`), so a plain `apiKey` that happens to be
an OAuth access token still gets the full Claude Code request shape.

The hook is a models.json `!command` on purpose. A provider `apiKey` is re-executed on
every provider request, uncached, while an `auth.json` `!command` is cached for the whole
process and only re-runs after a 401. Per-request resolution is what lets a switch land
on the next request.

## Inside Prime Agent: the /account extension

`legacy/prime/pi-pool-extension/index.ts` is a Prime Agent extension. `install.py` ships it
as `app/extension` in each release and links that into `~/.prime/agent/extensions/pi-pool`.
In the checkout it calls the CLI in `packages/pi-pool/bin`, and in a release the CLI of `current`. It uses only the public extension API, so a Prime Agent update
needs nothing re-applied. Earlier versions also patched Prime's bundled JavaScript for
the tray line. Prime 0.9.5 ships as one compiled binary, so that patch is gone.

| part | what it does |
|---|---|
| `/account` | pick this session's account, or follow the pool. Accounts that take the session are listed first, best score first |
| account line | one widget line by the editor: `account <email> 5h 25% · week 7% · fable 12%`, plus `→ <email>` when the next request switches. Drawn at session start, on model change, after every turn, and every 60 seconds. One `pi-pool who` run per 60 seconds serves every session in the process, and a model or account change runs it at once. A session with no UI and an RLM child session run no `who` at all (`test/test_extension_status.py`) |
| login adoption | at session start it runs `pi-pool adopt-logins` (next section) and tells you if it moved a login |
| 429 swap | on a 429 it runs `pi-pool limited`; when another account takes the session it drops the reset from the message so Prime retries in about a second on that account, else it sets the reset to the session's slot (see "A 429 moves the session in the same turn") |
| hook retry | a turn that failed with "Failed to resolve API key ... pi-pool-token" loses Prime's lifecycle-failure tag, so Prime retries it like any unclassified error, also when the `pi-pool who` run prints nothing, as on a Mac that slept through it; when `pi-pool who` shows the session waiting, the failure becomes a rate limit that waits until its slot |
| refusal probe | at session start it runs `pi-pool probe`, which sends one free `count_tokens` request per account with a valid token, at most every 6 hours. `pi-pool refresh` sends the same probe right away to each Claude account whose usage read failed, since a revoked token fails the read with no reason and trees wait for an account with no fresh read. A refused account gets a 24h cooldown in the pool. A successful `pi-pool login` drops a `needs terms` or `token rejected (401)` cooldown |

Prime 0.9.5 keeps `setStatus` text but its footer never draws it, which is why the account
line is a widget.

## A stored /login would bypass the pool

Prime resolves a provider's key from `auth.json` first and runs the models.json
`!command` only when `auth.json` has nothing for that provider. A `/login` for
`anthropic` or `openai-codex` therefore silently takes every request away from the pool.

`pi-pool adopt-logins` moves such a login out of `auth.json` into `fallback.json`, under
Prime's own `auth.json.lock`. It only touches providers whose models.json `apiKey` is the
pool hook. The login still serves as the fallback: when no pooled account can serve, the
hook refreshes and returns it (both providers). The extension runs this at every session
start, so a new `/login` is adopted the next time a session starts. A worker that already
holds the login in memory keeps using it until its session is rebuilt.

## Codex WebSocket reuse after a switch

Prime caches one Codex WebSocket per session, keyed by session id only. After the pool
moves a session to another Codex account, requests keep riding the open socket, which
was authorized as the old account, until the socket closes (idle timeout or an error).
If that matters, set `"transport": "sse"` in `~/.prime/agent/settings.json`: every
request then carries the current token, at the cost of the WebSocket's cached context.

## The turn queue

The queue caps how many session runs work at once on this machine, whatever their tree or account.
Each machine keeps its own queue in `~/.config/pi-pool/turns.json` under its own lock, `turns.lock`, apart from the account `state.json` and its `lock`.
One run of one session holds one working slot from its first model call to its agent_end.

- `pi-pool admit <session> [--tree <root>] [--pid <n>] [--wait | --renew]` prints `{"state","kind","position","total"}`, where the state is admitted, queued or off.
- `--tree` defaults to the calling process's session tree and `--pid` to the calling process, whose exit drops the entry.
- The CLI reads and ignores `--parent` and `--class`, which the extension before 10-20 still passes from sessions that loaded it.
- With `--wait` the command prints one line each time its place changes and blocks until it prints the admitted or off line.
- `--renew` renews a running session's lease, and a session whose slot lapsed works again at once and never queues.
- `pi-pool release <session> [--queued-input]` frees the slot or drops the queue entry, and a second release does nothing.
- `pi-pool owner-turn <session>` marks the session's next admit as the owner's, which runs at once, and an agent run of the session already in the queue starts at once as kind `ahead`. While the queue is off it does nothing and prints `{"session","state":"off"}`.
- `pi-pool lead [<session>...]` replaces the lead list, the sessions whose queued runs start before every other run, and prints `{"lead": [...]}`. With no sessions it clears the list, and the same list again writes nothing.
- `pi-pool lead --add <session>...` and `pi-pool lead --drop <session>...` change only the named sessions inside the queue's lock and keep every other id, for a second writer that shares the list.
- `pi-pool park <session>` parks a queued run and prints `{"state":"parked","retry_at",...}`, or the admit reply when its slot came first (see Parked runs below).
- `pi-pool queue --json` prints the working runs with their kind (`slot`, `owner` or `ahead`), the queued runs with their positions, waits and `lead` flag, and the `lead` list.
- `pi-pool snapshot --json [--thread <session> <model>]... [--tree <session>]...` prints `queue --json`, `config`, and for each thread `who --json` and `ls --json` per provider as one JSON line of `{code, out, err}` parts, each what the separate command prints. The chat service reads the pool this way, one process per 2 s at most (`pool/snapshot.py`). Each `--tree <session>` adds `{session, priority, label}` to `trees`, the account class (rule R7) that `priority --session <session>` keeps on that tree's record.

Queued runs of the lead sessions start first in the order they asked, and then every other run in the order it asked.
A run released while its tree waits for an account, or released with input already queued in Prime, keeps its place for the session's next run, which asks again with the place of the run that let go.
The extension passes `--queued-input` at an agent_end when `ctx.hasPendingMessages()` is true, because a steer ends the running run after its model step and the next run starts at once to read it.
Any other released run keeps its place for `REASK_SEC` (2 s), so a session on an extension loaded before `--queued-input` whose next run starts at once keeps it too.
On 10-22 the metal box owner 01a11d24 got 3 runs from 09:57Z to 13:34Z, each after a wait of 2,802 s to 5,799 s at the back of the line, and each held its slot for under 70 s.
The lead list holds no kind and skips no limit, so a lead run waits for a free slot like any run.
pi-pool does not know what a lead session is. The chat service writes the ids of the chats that run on this machine with `pi-pool lead` each time its chat list loads or changes (`leadWriter` in legacy/prime/user-history/src/chat-hosts.ts), and it reaches another machine's queue through that machine's prime-relay (`POST /v1/lead`).
pi-host adds the root session of each open comm thread with `lead --add` and drops it with `lead --drop` when the thread closes (`packages/pi-host/src/durable/pool-labels.ts`). The chat service's writer keeps each id on the list that it did not write itself, so both writers share the list.
A replay of the runs of 10-20 and 10-21 with their real arrival times, hold times and slot counts cut the chat heads' p90 queue wait from 139 s and 414 s to 4 s and 6 s, while the job runs' p90 rose 2 to 5%.
A run starts while the machine has fewer than `working_max` runs working and the run's tree fewer than `tree_working_max`, and every working run counts toward both.
The owner sets both numbers by hand on each machine with `pi-pool set`, and no code changes them (owner, c88 on 10-16 and again on 10-19).
An owner run never waits and still counts toward the limit, so background work waits behind it.
Only the chat service marks an owner turn, with `pi-pool owner-turn` right before it sends the owner's prompt, on the machine that runs the session, and over ssh for a session on another machine (`ownerTurnMarker` in legacy/prime/user-history/src/chat-pool.ts).
The extension marks none, because every prompt the daemon delivers reads as input source `interactive`: on 10-14 that hook marked 21 [job] notices, 6 [brief check] notes and 51 duty and check-in briefs as owner turns.
An entry whose Prime worker or waiting `admit --wait` process is gone is dropped, and so is a slot whose lease (`lease_s`, 1,800 s) runs out.
`pi-pool set agent_queue_on 0` turns the queue off and keeps the limits, and every admit then answers off.
Every `pi-pool set` records who ran it and when under `set_by` in config.json and as a `set` line in pi-pool.log with the old value.
`queue --json` carries `working_max_set` ({by, at}), which is null while the default 16 holds.

The extension's `context` handler, which Prime awaits before every model call from every turn source, asks at a run's first model call.
A queued run waits inside the worker, reads `turns.json` once a second and asks again every 30 s, and gets one `pi-pool-queue` entry in its transcript that reads "Queued for a working slot, 3rd of 7".
Stop reaches the waiting handler through `ctx.signal` and drops the entry (`legacy/prime/pi-pool-extension/native/queue.mjs`).
While the run holds its slot, its model calls renew the lease at most once every 5 minutes, and a timer releases the slot when it finds the session idle, because agent_end does not fire on some aborts.
A run stuck in one tool call makes no model call, so its slot lapses after `lease_s` and its next model call takes it back at once: at 11:02 KST on 10-14 four runs held slots 2,653 to 2,937 s inside one bash or aside_browser call.
A failed admit lets the run go, so a broken queue never stops the machine's agents.

### Parked runs

A queued run still holds its worker and its Python kernel while it waits.
At 05:10Z on 10-27, 34 workers on us-metal02 whose sessions were only queued held 15.06 GB, and their 55 kernels held 3.25 GB.
So a run still queued after `PARK_AFTER_MS` (60 s, in the extension) parks, and Prime can let its worker go until its slot comes.

1. The extension runs `pi-pool park <session>`, which keeps the entry at its place in `queued` with no pid and `parked` {at, retry_at}, where retry_at is `PARK_BACKSTOP_SEC` (1,200 s) away.
2. The extension hands Prime a credential wait until retry_at for the run's model call (`ctx.waitForCredential`), and the model call goes. It passes `{ waitingFor: "a working slot, place N of M" }` with its place at the park, which a load.3 Prime (schema 39) reports as the session's waiting state, and an older Prime drops. Prime parks the turn when the wait outlasts idleEvictionMinutes (15 on us-metal02), and keeps it on a timer in the worker otherwise.
3. The admit pass starts a parked entry like any other run, in the same order and under the same limits, and the slot keeps `parked` on a `WAKE_LEASE_SEC` (60 s) lease.
4. After the lock, the process that started the slot spawns `pi-pool wake-parked <session>`, which runs `prime-agent wake <session>`. The answer `{"woke": "timer"}` or `{"woke": "park"}` means the session reloads and continues its turn.
5. The resumed turn's model call asks as usual, finds its slot, and its ask drops `parked` and sets its pid and full lease.

A wake that fails, or a slot that no ask takes within its lease, goes back to its place with `woke` set, and the admit pass skips it until the session asks again at retry_at.
A parked entry whose session has not asked by retry_at plus another `PARK_BACKSTOP_SEC` ended for good, and the sweep drops it, as it does after a Stop that cancels Prime's park.
A release drops a parked entry like any queued one, and the agent_end of a parked turn releases nothing.
`queue --json` lists a parked run as queued with `"parked": true`.
Only a Linux box with `prime-agent` on PATH parks, and the Mac never does, so a `park` there answers the admit reply with `"park": "unsupported"`.
A Prime without `ctx.waitForCredential` never parks, and its runs wait in the worker as before.
`park` and `wake-parked` stay on this machine when remote.json sends account commands to another pool.

The first write after the 10-20 release moves the queue out of `state.json`. Its `turns` key goes to `turns.json` and leaves `state.json`, and a run that held a lent slot or a prod turn keeps working on a slot of its own.
Until that write, `queue --json` reads the old key.

A replay of the 852 runs that started 10-14 02:00-03:00 KST, when load reached 208, runs every run and never more than 16 at once (`test/test_turns.py`).

Rollout: `install.py` runs the Python tests and checks only the token hooks, and a running session keeps the extension code it loaded until the session is rebuilt, so the queue reaches each session at its next load, reload or worker restart.

## Config

`~/.config/pi-pool/config.json`, defaults in `DEFAULTS` (pool/base.py): `refresh_skew_sec`,
`admit_5h_max_pct`, `low_admit_5h_max_pct`, `seven_day_max_pct`, `admit_slot_sec`,
`admit_per_unit`, `tier_units`, `max_moves_per_day`, `cooldown_sec`,
`switch_models`, `pin_ttl_sec`, `active_session_sec`,
`refused_cooldown_sec`, `probe_interval_sec`, and the turn queue's `agent_queue_on`,
`working_max`, `tree_working_max` and `lease_s`, and `no_model_room` (`wait`, `switch` or
`fail`, the only values `pi-pool set` takes for it). `pi-pool set` takes a JSON object for
`tier_units` and `max_moves_per_day`. `five_hour_max_pct`, the runway keys
(`burn_5h_pct_per_hour`, `burn_week_pct_per_hour`, `runway_horizon_hours`,
`min_runway_hours`), the R2 projection keys `tree_5h_pct_per_min` and `spending_tree_sec`, `allow_active_account`, the prod keys `prod_deploy_owners`, `prod_runs_file`, `alert_bridge_file` and `prod_turns_on`, the queue key `queue_aging_s`, the R5 backoff key `depleted_backoff_max_sec`, the memory keys `memory_governor_on`, `spawn_hold_on` and `pressure_working_max`, and v1's `hold_sec`, `switch_improvement`, `assignment_scope` and `mode`
are gone; a leftover key in `config.json` is ignored.

## Safety properties

- Prime receives access tokens only. Refresh tokens stay in private stores and rotation journals.
- A refresh takes the provider's index lock and writes the rotation straight back.
- Rotations are journalled to `rotations/` before the write; a crash in that window is
  healed on the next vend.
- The pool flock is never held across a refresh, so `pi-pool use` never queues behind one.
- Every wait is budgeted under pi's 10s hook timeout. Prime measures that timeout by the
  wall clock and drops the hook's stderr. A hook it kills logs one `hook_killed` line with
  the stack it was in, `wall_sec` and `awake_sec`. A `wall_sec` far above `awake_sec` means
  the Mac slept while the hook ran. Prime 0.9.8 tags that failure an agent lifecycle failure
  and never retries it, so the extension takes the tag off and Prime's own retry runs the
  hook again, up to `retry.maxRetries` times (`legacy/prime/pi-pool-extension/native/hook-timeout.mjs`).
- A writer killed between its write and its rename leaves `<file>.tmp.<pid>`. The next
  save of that file removes every such file whose pid is gone.
- A failure on either provider degrades to `fallback.json` (your own login, a separate
  grant family) rather than "No API key found".

## Footguns

- `/login` writes an entry back into `auth.json`, which outranks the pool hook until the
  next session start adopts it (or run `pi-pool adopt-logins`).
- `ANTHROPIC_API_KEY` / `ANTHROPIC_OAUTH_TOKEN` in the environment outrank the hook.
- `pi-pool use` needs a session. Outside one, pass `--session <id>`.
- Third-party harness usage meters against each account's own quota.

## Rollback

`install.py rollback` puts the previous release back in one rename and checks both hooks.
With no previous release it puts back the links the first install replaced.
To stop using the pool hook, remove the extension link `~/.prime/agent/extensions/pi-pool`
and restore the previous provider configuration from your own backup of `models.json`.
`fallback.json` holds any adopted login; copy an entry back into `auth.json` to restore it.
Do not edit or copy files under `~/.local/share/pi-pool`; install a commit instead.

## Upstream Pi: the pi-pool package

The `pi-pool` extension for upstream Pi, build step 5.
It gives every request on a pooled provider the account pi-pool picks for the session's tree, through pi-pool's own token hook called as a client.
It calls the same hook, hookd, turn queue and CLI verbs that Prime uses.

### How a request gets its account

```mermaid
sequenceDiagram
participant S as Pi session
participant X as pool extension
participant H as pi-pool-token (hookd)
participant A as api.anthropic.com
S->>X: context, before the model call
X->>H: --cli admit <session> (turn queue)
S->>X: before_provider_headers
X->>H: --provider anthropic, PI_POOL_SESSION_KEY = tree
H-->>X: token, or exit 75 with retryAt
X->>X: wait for the slot, ask again every 30 s, Escape ends it
X->>S: authorization Bearer <token>
S->>A: request
A-->>S: 429
S->>X: message_end
X->>H: --cli limited
X->>S: retryable "429 rate limit ... the retry uses <next>"
S->>X: Pi's retry, before_provider_headers again
```

1. The extension keys each session's calls by its tree: `PI_POOL_SESSION_KEY` carries the root session id, which `rootOf` finds through the parent links pi-rlm assigns in `pi-family/registry.ts`, and the session's own id.
2. Every pool CLI verb already reads `PI_POOL_SESSION_KEY` (`pool/registry.py` `session_key`), so Prime's daemon variables are not needed and the extension drops any `PRIME_AGENT_INTERNAL_*` variable it inherits.
3. Anthropic vends in `before_provider_headers`, and the extension registers an `sk-ant-oat01` placeholder key so Pi takes its OAuth path.
4. openai-codex vends in a `streamSimple` wrapper, because Pi's codex provider writes `Authorization` and `chatgpt-account-id` from its own key after the caller's headers (`pi-ai` `openai-codex-responses.js:1302`).
5. A slot wait (the hook's exit 75 under `PRIME_CREDENTIAL_COMMAND_PROTOCOL=1`) waits inside that call with no time limit, which replaces Prime's credential wait and its park.
6. `message_end` turns a 429, an account-level 400 or 403, or a hook that gave no token into an error Pi's own retry accepts, and Pi's retry asks the hook again.
7. Pooled anthropic sessions get Prime's base preamble from `pi-family/preamble.ts` when nothing set `customPrompt`, because Anthropic answers Pi's default preamble on a subscription token with a 400.
8. The turn queue, `/account`, the account line in the footer, `adopt-logins` against Pi's own `auth.json`, and the release and `model --clear` on `session_shutdown` work as the Prime extension did.

### Limits on Pi 1.4.0

1. Pi keeps no status or response headers on a failed message, so the extension reads the status from the SDK's error text and marks a 429 for 5 minutes unless pi-ai's "Server requested <n>s retry delay" lead gives the reset.
2. Pi retries a turn 3 times by default (`retry.maxRetries`), so a tree that meets four limited accounts in a row ends its turn.
3. `ctx.hasPendingMessages()` ignores custom messages, so `release --queued-input` can miss a pending agent-message steer.

### Files

| Path | What it holds |
|---|---|
| `src/pi/index.ts` | The stock Pi extension: providers, hooks, turn queue and `/account`. `package.json`'s `pi.extensions` names it. |
| `src/durable/pool-provider.ts` | The pi-durable entry, `@sieun-pi/pi-pool/durable`: `poolProvider()`, a pi-ai Provider that vends each request's account and turns a slot wait into a stored sleep. pi-host uses it. |
| `src/core/pool-cli.ts` | Pool calls, the session key environment and the vend and slot-wait loop (`@sieun-pi/pi-pool/pool-cli`). |
| `src/core/errors.ts` | The `message_end` rewrite of 429, 400 and 403 failures (`@sieun-pi/pi-pool/errors`). |
| `src/core/turns.ts` | The turn queue wait on `turns.json`. |
| `src/core/account.ts` | `/account` and the account line. |
| `src/retries.ts` | The retries a pooled provider takes on, off Pi's retry budget, which pi-host and pi-rlm read too. |
| `check/` | The Q2 probe, the fake Anthropic server and the tmux rig that drives the real `pi` TUI. |
| `test/` | Unit and runtime tests, and `fake-pool.mjs`, a stand-in for `pi-pool-token`. |

### Use it

Install the Python side once, then add the package to stock Pi, or load it for one run.

```sh
/usr/bin/python3 -B packages/pi-pool/install.py
pi install ./packages/pi-pool
pi -e packages/pi-pool/src/pi/index.ts --model anthropic/claude-opus-5-5
```

`PI_POOL_TOKEN_BIN` points the extension at another hook, and `PI_POOL_DIR` at another pool folder.

### Checks

```sh
cd packages
node --import tsx --test --test-force-exit "pi-pool/test/*.test.ts"
(cd pi-pool && /usr/bin/python3 -B -m unittest discover -s test)
python3 -B pi-pool/check/tui-hold.py --name hold --wait-sec 600 --scratch <dir> --out <dir>
python3 -B pi-pool/check/tui-hold.py --name esc --wait-sec 3600 --escape-after 600 --scratch <dir> --out <dir>
```
