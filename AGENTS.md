# sieun-pi

This repository owns the custom Prime Agent setup. Runtime credentials, account stores, logs, session history and learned memories stay outside Git.

Use the root commands `npm run check` and `npm run build:all`. A new box gets its profile from `sieun-pi plan` and `sieun-pi apply` (`scripts/cli.mjs`), as `docs/install.md` shows.

The pool runs from an installed copy, not from this checkout. A change under `packages/pi-pool` or `legacy/prime/pi-pool-extension` is live only after you commit it and run `/usr/bin/python3 -B packages/pi-pool/install.py`; `install.py rollback` undoes the last install. Never edit files under `~/.config/pi-pool` or `~/.local/share/pi-pool`.

Every box runs `components/prime-sync` each minute, which fast-forwards its checkout to GitHub `main`. When `main` changes a path that `install-manifest.json` carries, prime-sync installs it as `~/.local/share/sieun-pi-runtime/current`. Skills and `config/AGENTS.md` link from that runtime, so a pushed skill or rule edit reaches every box within one run. A box with no runtime links from the checkout. Dependencies stay inside the runtime, because macOS returns `EPERM` when a compiled Prime worker reads a checkout under Documents. Harness entries and the corrections ledger sync through the private repo `sieu-n/prime-shared-state` without a commit here. Install a prime-sync change with `python3 -B components/prime-sync/install.py --ref <sha>` on each box.

Workers own disjoint directories. Do not change another worker's files. A job commits only its own files and pushes `main` itself, with no review round before the push (c74). Every commit on `main` must ship on its own. When a change spans pi-host and apps/chat, or other parts released apart, push the added field and its data before the reader, or both in one commit.

The live Prime chat on :5182 runs from `~/.local/share/sieun-pi-chat/current`. Release a commit to it only with `node scripts/release-chat.mjs <sha>`, after you push the commit to origin `main`. It refuses a commit older than the live one unless you pass `--rollback`. `skills/board/references/git.md` has the flags.

Release apps/chat on :5184 with `node scripts/release-apps-chat.mjs <sha>` in a detached `systemd-run` unit, as the sw-factory skill shows.

Only agent factory's work thread installs pi-host, with `node scripts/install-pi-host-box.mjs --ref origin/main`, and other threads send it the pushed sha.

Never kill the Prime Agent supervisor (`prime-agent --mode daemon` on `daemon.sock`) or its workers, run `prime-agent shutdown`, or boot out `com.sieun.agent-chat` to free memory or unstick agents. Each one aborts every running turn and archives every live session, and that work waits until someone resumes it. To free memory, stop only finished or idle sessions (owner rule c88). To restart one stuck agent, run `prime-agent stop <agent>`. A chat release restarts the chat service and leaves the daemon running.

Never attach a debugger, send SIGUSR1 or evaluate code inside the live chat service process, because an `import()` run through its inspector once made the live chat exit. Debug a copy started with its own `--port` and `--data-dir`.

Every limit in sieun-pi and pi-pool is a soft cap, which states its target, flags an overrun and lets the action through (owner rule c98). A limit stays hard only when it guards data integrity, security and auth, money, an outside send (c37), a vendor limit or a destructive action on shared state. Each hard limit carries a one-line reason beside it that names which of these it is. Account limits and switching rules in pi-pool, such as admission thresholds, slots, move budgets, the turn queue and usage limits, stay hard, and nobody changes them without asking the owner.

To install a third-party skill the owner names, install that upstream package once and untouched, with no rewritten sections, second copy or extra rules beside it (c226).

Use the repository environment for Python and TypeScript checks. Keep source provenance and third-party notices. Do not publish this repository publicly or to npm without approval.

Several sessions share this checkout and its index, and prime-sync moves it to origin `main` each minute. Commit only through a private index, and leave no local commit here.

1. Run `git fetch -q origin main` and pin `T=$(git rev-parse origin/main)` once.
2. In one shell, run `export GIT_INDEX_FILE=<tmp file>` and `git read-tree $T`.
3. Run `git apply --cached` on a patch of only your hunks, cut from `git diff HEAD -- <your files>`, and `git add -- <new files>`.
4. Run `C=$(git commit-tree $(git write-tree) -p $T -F <message file>)` and `unset GIT_INDEX_FILE`.
5. Check that `git diff --stat $T $C` lists only your files, then run `git push origin $C:main`.
6. Run `git reset -q -- <your files>` to put any entry you staged in the shared index back on HEAD, and prime-sync moves the files to the new tip.

When the push is refused, start again at step 1 on the new tip. Never pull, rebase, stash, amend, run `git commit` or move `main` in this checkout.

`npm run develop` sets `core.hooksPath` to `scripts/git-hooks`. Its pre-push hook refuses a push whose commits delete more than 20 tracked files or more than 5% of the tree. A real cleanup passes with the line `Deletes: <n> files on purpose` in its message.
