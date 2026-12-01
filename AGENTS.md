# sieun-pi

This repository owns the custom Prime Agent setup. Runtime credentials, account stores, logs, session history and learned memories stay outside Git.

Use the root build, check and apply commands. Do not change the live setup from a worker. Only the coordinating session applies it after isolated-profile verification.

The pool runs from an installed copy, not from this checkout. A change under `packages/pi-pool` or `legacy/prime/pi-pool-extension` is live only after you commit it and run `/usr/bin/python3 -B packages/pi-pool/install.py`; `install.py rollback` undoes the last install. Never edit files under `~/.config/pi-pool` or `~/.local/share/pi-pool`.

Every box runs `components/prime-sync` each minute, which fast-forwards its checkout to GitHub `main`. When `main` changes a path that `install-manifest.json` carries, prime-sync installs it as `~/.local/share/sieun-pi-runtime/current`. Skills and `config/AGENTS.md` link from that runtime, so a pushed skill or rule edit reaches every box within one run. A box with no runtime links from the checkout. Dependencies stay inside the runtime, because macOS returns `EPERM` when a compiled Prime worker reads a checkout under Documents. Harness entries and the corrections ledger sync through the private repo `sieu-n/prime-shared-state` without a commit here. Install a prime-sync change with `python3 -B components/prime-sync/install.py --ref <sha>` on each box.

Workers own disjoint directories. Do not change another worker's files. A job commits only its own files and pushes `main` itself, with no review round before the push (c74).

The live Prime chat on :5182 runs from `~/.local/share/sieun-pi-chat/current`. Release a commit to it only with `node scripts/release-chat.mjs <sha>`, after you push the commit to origin `main`. It refuses a commit older than the live one unless you pass `--rollback`. `skills/board/references/git.md` has the flags.

Release apps/chat on :5184 with `node scripts/release-apps-chat.mjs <sha>` in a detached `systemd-run` unit, as the sw-factory skill shows.

Only agent factory's work thread installs pi-host, with `node scripts/install-pi-host-box.mjs --ref origin/main`, and other threads send it the pushed sha.

Never kill the Prime Agent supervisor (`prime-agent --mode daemon` on `daemon.sock`) or its workers, run `prime-agent shutdown`, or boot out `com.sieun.agent-chat` to free memory or unstick agents. Each one aborts every running turn and archives every live session, and that work waits until someone resumes it. To free memory, stop only finished or idle sessions (owner rule c88). To restart one stuck agent, run `prime-agent stop <agent>`. A chat release restarts the chat service and leaves the daemon running.

Never attach a debugger, send SIGUSR1 or evaluate code inside the live chat service process, because an `import()` run through its inspector once made the live chat exit. Debug a copy started with its own `--port` and `--data-dir`.

Every limit in sieun-pi and pi-pool is a soft cap, which states its target, flags an overrun and lets the action through (owner rule c98). A limit stays hard only when it guards data integrity, security and auth, money, an outside send (c37), a vendor limit or a destructive action on shared state. Each hard limit carries a one-line reason beside it that names which of these it is. Account limits and switching rules in pi-pool, such as admission thresholds, slots, move budgets, the turn queue and usage limits, stay hard, and nobody changes them without asking the owner.

To install a third-party skill the owner names, install that upstream package once and untouched, with no rewritten sections, second copy or extra rules beside it (c226).

Use the repository environment for Python and TypeScript checks. Keep source provenance and third-party notices. Do not publish this repository publicly or to npm without approval.

Several sessions share this checkout and its index. Commit only your own files with `git add -- <new files>` and then `git commit -m "..." -- <your files>`. That commit also updates the shared index for those paths. When another session has uncommitted hunks in a file you changed, `git commit -- <file>` takes them too. In that case, stage only your hunks with `git apply --cached` of your trimmed `git diff -- <file>`, check `git diff --cached`, and run `git commit` with no path. If you commit through a private index built from HEAD instead, run `git add -- <your files>` on the shared index afterwards, or the shared index keeps the old entries.

`npm run develop` sets `core.hooksPath` to `scripts/git-hooks`, whose pre-commit hook refuses a commit that carries stale index entries left behind by another session's private-index commit. Its commit-msg and pre-push hooks refuse a commit that deletes more than 20 tracked files or more than 5% of the tree. A real cleanup passes with the line `Deletes: <n> files on purpose` in its message.
